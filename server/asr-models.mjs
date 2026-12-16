export const PRIMARY_ASR='qwen3-asr-flash-filetrans';
export const AUDIO31='qwen-audio-3.1-asr-flash-filetrans';
export const ASR_MODELS={
 [AUDIO31]:{name:'千问 Audio 3.1',protocol:'audio31',languages:'zh en ja ko vi th id ms tl hi ar fr de es pt ru it nl sv da fi no el pl cs hu ro'.split(' ')},
 [PRIMARY_ASR]:{name:'千问3 ASR',protocol:'qwen3',languages:'zh yue en ja de ko ru fr pt ar it es hi id th tr uk vi cs da tl fi is ms no pl sv'.split(' ')}
};
