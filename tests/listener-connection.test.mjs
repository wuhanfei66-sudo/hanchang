import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

// Exercise the actual room handlers without loading the UI or opening a socket.
const app = readFileSync(new URL('../client/app.js', import.meta.url), 'utf8');
function section(start, end) {
  const from = app.indexOf(start), to = app.indexOf(end, from);
  assert(from >= 0 && to > from, 'Missing application section ' + start + ' to ' + end);
  return app.slice(from, to);
}
const handlers = section('function currentCatalog()', 'async function act(') + section('let expiryTimer,', 'const roomRow =') + section('let lastSocketData', 'const atmosphere =');

function room() {
  let now = 0, wall = 100000, nextId = 0;
  const timers = new Map(), sessions = new Map(), calls = [];
  function timeout(fn, ms) {
    timers.set(++nextId, {fn, at:now + ms});
    return nextId;
  }
  function advance(ms) {
    const target = now + ms;
    while (timers.size) {
      const [id, timer] = [...timers].sort((a,b) => a[1].at - b[1].at)[0];
      if (timer.at > target) break;
      now = timer.at;
      timers.delete(id);
      timer.fn();
    }
    now = target;
  }
  const engine = {
    offset:0, attach() { this.clockSynced = false; }, resetListening() { calls.push('reset'); }, stopTalk() {},
    close() { calls.push('close'); }, async receive() { calls.push('audio'); },
  };
  const box = {
    rtt:{},window:{addEventListener(){}},navigator:{onLine:true},document:{addEventListener(){},getElementById:id=>id==='network-rtt'?box.rtt:null},URL, crypto, base:'https://test.invalid/sing/', identity:{token:'fixture'}, state:{party:{id:'room'}},
    sessionStorage:{getItem:key=>sessions.get(key), setItem:(key,value)=>sessions.set(key,value)},
    performance:{now:()=>now}, Date:{now:()=>now+wall}, setTimeout:timeout, clearTimeout:id=>timers.delete(id),
    ws:null, connected:false, reconnectTimer:null, clockTimer:null, engine,
    drawRoom() {}, drawHome() {}, closePanel() {}, notify() {},
    WebSocket:class {
      static CONNECTING=0;
      close(){this.readyState=3;this.onclose?.({code:1006});}
      constructor(url) { this.session = url.searchParams.get('session'); this.readyState = 0; this.sent = []; }
      send(raw) { this.sent.push(JSON.parse(raw)); }
      open() { this.readyState = 1; this.onopen(); }
      drop(code=1006) { this.readyState = 3; this.onclose({code}); }
      pong(ping, time) { this.onmessage({data:JSON.stringify({type:'pong', id:ping.id, clientAt:ping.at, now:time})}); }
    },
  };
  runInNewContext(handlers, box);
  box.connect();
  return {box, engine, calls, advance, moveClock(ms) { wall += ms; },
    wait() { assert.equal(timers.size, 1); return [...timers.values()][0].at - now; },
    idle() { assert.equal(timers.size, 0); }};
}

test('开场快速校时，优先采用低往返耗时样本，随后保持 5 秒心跳', () => {
  const r = room(), socket = r.box.ws;
  socket.open();
  for (const [i, rtt, offset, expected] of [[0,90,300,300],[1,16,240,240],[2,100,290,240]]) {
    if (i) { assert(r.wait() < 500); r.advance(r.wait()); }
    const probe = socket.sent[i];
    assert.equal(probe.type, 'ping');
    r.advance(rtt);
    socket.pong(probe, probe.at + rtt/2 + offset);
    assert.equal(r.engine.offset, expected);
    assert.equal(r.box.rtt.textContent,rtt+' ms');
  }
  assert.equal(r.wait(), 4900);
  r.advance(r.wait());
  assert.equal(socket.sent.length, 4);
  assert.equal(r.wait(), 5000);
});

test('无效、重复、超过时限的回包不能改钟，系统改时后丢弃旧样本', () => {
  const r = room(), socket = r.box.ws;
  socket.open();
  const ping = socket.sent[0];
  r.advance(10);
  socket.pong({...ping, id:'unknown'}, ping.at + 42);
  assert.equal(r.engine.offset, 0);
  assert.equal(r.engine.clockSynced, false);
  socket.pong(ping, ping.at + 42);
  assert.equal(r.engine.clockSynced, true);
  socket.pong(ping, ping.at + 999);
  assert.equal(r.engine.offset, 37);
  r.advance(r.wait());
  const stale = socket.sent[1];
  r.advance(2100);
  socket.pong(stale, stale.at + 100);
  assert.equal(r.engine.offset, 37);
  r.moveClock(3000);
  r.advance(r.wait());
  const fresh = socket.sent.at(-1);
  r.advance(60);
  socket.pong(fresh, fresh.at - 3000 + 37 + 30);
  assert.equal(r.engine.offset, -2963);
});

test('断开立即清空收听，连续失败退避，稳定恢复后首次重试重新加快', () => {
  const r = room(), first = r.box.ws;
  first.open();
  first.drop();
  assert.deepEqual(r.calls, ['reset']);
  for (let n=0; n<8; n++) {
    const ms = r.wait();
    if (!n) assert(ms >= 200 && ms <= 400);
    if (n >= 4) assert.equal(ms,4000);
    r.advance(ms);
    const socket = r.box.ws;
    assert.equal(socket.session, first.session);
    if (n % 2) socket.open();
    socket.drop();
    if (n < 4) assert(r.wait() > ms);
  }
  r.advance(r.wait());
  r.box.ws.open();
  r.advance(10000);
  r.box.ws.drop();
  assert(r.wait() <= 400);
});

test('旧连接不能改变新收听，身份已被其他设备接管时停止重试', () => {
  const r = room(), old = r.box.ws;
  old.open();
  old.drop();
  r.advance(r.wait());
  const fresh = r.box.ws;
  fresh.open();
  old.pong(old.sent[0], old.sent[0].at + 500);
  old.onmessage({data:new ArrayBuffer(4)});
  old.drop(4001);
  assert.equal(r.engine.offset, 0);
  assert.equal(r.engine.clockSynced, false);
  assert.deepEqual(r.calls, ['reset']);
  fresh.onmessage({data:new ArrayBuffer(4)});
  assert.deepEqual(r.calls, ['reset','audio']);
  fresh.drop(4001);
  assert.equal(r.box.state, null);
  assert.equal(r.calls.at(-1), 'close');
  r.idle();
});

test('在线恢复不重复拨号，黑洞连接限时重连',()=>{
 const r=room(),old=r.box.ws;old.open();r.advance(5200);r.box.recoverLink();
 assert.equal(r.box.ws,old);r.advance(3000);r.box.recoverLink();
 assert.notEqual(r.box.ws,old);assert.equal(old.readyState,3);assert.deepEqual(r.calls,['reset']);
 const current=r.box.ws;r.box.recoverLink();assert.equal(r.box.ws,current);
 r.advance(10001);assert.equal(current.readyState,3);assert(r.wait()<=400);
});
test('后台不会因系统挂起切断连接，回到前台后主动检查',()=>{
 const r=room(),before=r.box.ws;before.open();r.box.document.hidden=true;
 r.advance(14000);assert.equal(before,r.box.ws);r.box.document.hidden=false;
 r.box.recoverLink();assert.notEqual(r.box.ws,before);
});
