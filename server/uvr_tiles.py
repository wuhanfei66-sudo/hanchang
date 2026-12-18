"""Bounded evaluation of the pinned MDX-Net CPU graph, batch 1.

Keep the original weights and node bytes. The two widest resolutions use
time stripes. Three 3x3 convolutions need 3 neighbouring time positions
on each side. Use 4 so the 2x down/up-sampling grid always lines up.
Dense frequency transforms always receive every frequency bin.
The 144 MiB outer skip is regenerated stripe by stripe instead of stored.
Nothing here runs on user-supplied models.
"""
import hashlib
import numpy as np

# Only the wire types in our digest-pinned ModelProto are needed. This
# avoids adding a full ONNX graph package to the small server at runtime.
from pathlib import Path
def dec(b,p=0):
 n=0;top=0
 while True:
  v=b[p];p+=1;n|=(v&127)<<top
  if v<128:return n,p
  top+=7
def fields(b):
 p=0
 while p<len(b):
  k,p=dec(b,p)
  w=k&7
  if w==0:v,p=dec(b,p)
  elif w in (1,2,5):
   if w==2:n,p=dec(b,p)
   else:n={1:8,5:4}[w]
   v=b[p:p+n];p+=n
  else:raise ValueError(w)
  yield k>>3,v
def many(b,k):return [v for i,v in fields(b) if i==k]
def one(b,k,default=None):return next((v for i,v in fields(b) if i==k),default)
def varint(v):
    return bytes([v]) if v < 128 else bytes([128 + v % 128]) + varint(v >> 7)

def fld(k,v):
    if isinstance(v,int): return varint(k<<3)+varint(v)
    if isinstance(v,str):v=v.encode()
    return varint(k<<3|2)+varint(len(v))+v

def info(name,dims):
    shape=b''.join(fld(1,fld(1,n) if n else fld(2,'time_'+name)) for n in dims)
    t=fld(1,1)+fld(2,shape)
    return fld(1,name)+fld(2,fld(1,t))

def partitions(file):
    data=Path(file).read_bytes()
    if hashlib.sha256(data).hexdigest()!='8289784cda38543ff431add4070662813311a8cccfc0112ca82f76d9dba2b4ca':raise ValueError('unknown graph')
    g=one(data,7)
    nodes=many(g,1)
    if len(nodes)!=178:raise ValueError('invalid graph')
    header=b''.join(fld(k,v) for k,v in fields(data) if k in (1,8))
    def build(start,stop,inputs,outputs):
        block=nodes[start:stop]
        keys={k for n in block for k in many(n,1)}
        tensors=[t for t in many(g,5) if one(t,8) in keys]
        graph=b''.join(fld(1,n) for n in block)+fld(2,'part_'+str(start))
        graph+=b''.join(fld(5,w) for w in tensors)
        graph+=b''.join(fld(11,info(n,d))for n,d in inputs.items())
        graph+=b''.join(fld(12,info(n,d))for n,d in outputs.items())
        return header+fld(7,graph)
    a=(1,4,3072,0);b=(1,48,0,3072);c=(1,96,0,1536);d=(1,144,64,768)
    return [build(0,18,{'input':a},{'466':b,'469':c}),
            build(18,33,{'469':c},{'487':c,'490':(1,144,0,768)}),
            build(33,142,{'490':d},{'637':d}),
            build(142,159,{'637':(1,144,0,768),'487':c},{'659':c}),
            build(159,178,{'659':c,'466':b},{'output':a})]

class Bounded:
    def __init__(self,sessions,width=16):
        self.sessions=sessions
        if width not in (16,32):raise ValueError('invalid stripe size')
        self.width=width
    def slices(self,N):
        for i in range(0,N,self.width):
            j=min(N,i+self.width)
            lo,hi=max(0,i-4),min(N,j+4)
            yield i,j,lo,hi,i-lo,j-lo
    def encode(self,x,idx):
        size=256>>idx
        b=None if idx==0 else np.empty((1,48*(1+idx),size,3072>>idx),np.float32)
        c=np.empty((1,48*(2+idx),size//2,1536>>idx),np.float32)
        sess=self.sessions[idx]
        for i,j,l,h,u,v in self.slices(size):
            part=x[:,:,l:h,:] if idx else x[:,:,:,l:h]
            y,z=sess.run(None,{'469' if idx else 'input':np.ascontiguousarray(part)})
            if b is not None:b[:,:,i:j]=y[:,:,u:v]
            c[:,:,i//2:j//2]=z[:,:,u//2:v//2]
            del y,z
        return b,c
    def decode(self,x,skip,idx):
        size=256>>idx
        y=np.empty((1,96,128,1536) if idx else (1,4,3072,256),np.float32)
        session=self.sessions[4-idx]
        for i,j,l,h,u,v in self.slices(size):
            part=np.ascontiguousarray(x[:,:,l//2:h//2])
            if idx:
                bypass=np.ascontiguousarray(skip[:,:,l:h])
            else:
                # Regenerate the outer skip including the three rows of temporal context.
                front=max(0,l-4)
                back=min(size,h+4)
                part_in=np.ascontiguousarray(skip[:,:,:,front:back])
                bypass=self.sessions[0].run(['466'],{'input':part_in})[0]
                bypass=np.ascontiguousarray(bypass[:,:,l-front:h-front])
                del part_in
            z=session.run(None,{'637' if idx else '659':part,'487' if idx else '466':bypass})[0]
            if idx:y[:,:,i:j]=z[:,:,u:v]
            else:y[:,:,:,i:j]=z[:,:,:,u:v]
            del z,part,bypass
        return y
    def run(self,out,inputs):
        b,a=self.encode(inputs['input'],0)
        d,c=self.encode(a,1)
        del a
        e=self.sessions[2].run(None,{'490':c})[0]
        del c
        f=self.decode(e,d,1)
        del e,d
        return [self.decode(f,inputs['input'],0)]
