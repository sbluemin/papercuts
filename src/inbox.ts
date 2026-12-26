// Shared list chrome. Keep the report detail page independent of the inbox.
export const inboxCss = `
.wrap:has(.refine){
  --paper:#fff;--wash:#edf3ff;--line:#dcdfe6;--accent:#234db8;
  --status-new:var(--accent);
  max-width:80rem;padding-inline:clamp(1rem,3vw,2.5rem)
}
@media(prefers-color-scheme:dark){
  .wrap:has(.refine){--paper:#1c1d22;--wash:#222f4d;--line:#34363e;--accent:#96b7ff}
}
.wrap:has(.refine) .top{padding:1.25rem 0 .8rem;align-items:center}
.wrap:has(.refine) .mark{display:inline-flex;align-items:center;gap:.55rem;font-size:1.55rem}
.wrap:has(.refine) .mark::before{content:"";width:1.25em;height:1.25em;background:url(/favicon.svg) center/contain no-repeat}
.refine{background:var(--paper);border:1px solid var(--line);border-radius:.6rem}
.refine>summary{
  display:flex;align-items:center;gap:.7rem;padding:.75rem 1rem;
  font-size:.92rem;font-weight:550;cursor:pointer;list-style:none
}
.refine>summary::-webkit-details-marker{display:none}
.refine>summary::before{
  content:"";width:1.1rem;height:1.1rem;
  --rule:linear-gradient(currentColor,currentColor);
  background:var(--rule) 0 24%/100% 2px,var(--rule) 0 76%/100% 2px,
    var(--rule) 23% 8%/2px 42%,var(--rule) 77% 92%/2px 42%;
  background-repeat:no-repeat
}
.refine>summary::after{content:"";margin-left:auto;width:.46rem;height:.46rem;border:solid currentColor;border-width:0 2px 2px 0;transform:translateY(-2px) rotate(45deg)}
.refine[open]>summary::after{transform:translateY(2px) rotate(225deg)}
.refine>summary:hover,.refine[open]>summary{color:var(--accent)}
.refine #facets,.refine .explorer{margin-inline:1rem}
.refine .explorer{border:0}
.refine .filter a[aria-current]::after{background:var(--accent)}
.refine .filter a[aria-current]{color:var(--accent)}
.refine .list-head{align-items:center}
.refine .page-title{font-size:1rem;padding:0}
.refine .explorer button,.refine~#results .modes [aria-current]{background:var(--accent);color:var(--paper)}
.refine~#results .workbench{padding:1rem 0;gap:.5rem 1.4rem}
.refine~#results .ranges{margin-right:auto}
.refine~#results .modes{border:1px solid var(--line);background:var(--paper);padding:2px;border-radius:.5rem}
.refine~#results .modes a{min-height:2.15rem}
.refine~#results .applied a{background:var(--wash);color:var(--accent);border-color:transparent}
.refine~#results .applied a:hover{border-color:currentColor}
.queueBar,.previewNav{display:flex;align-items:center;gap:.85rem;flex-wrap:wrap;font-size:.84rem}
.queueBar{padding:.75rem 0 1rem}
.queueBar h1{font-size:clamp(1.55rem,2.6vw,2rem);line-height:1.2;letter-spacing:-.035em;margin-right:auto;padding:0}
.queueBar small{color:var(--muted);font-size:.63em;font-weight:500;letter-spacing:0;font-variant-numeric:tabular-nums}
.queueBar a{color:var(--muted);text-decoration:none}
.queueBar a:hover{text-decoration:underline}
.queueBar button,.previewNav button,.desk button.peek{min-height:2.1rem;font-size:.8rem;padding:.28rem .65rem}
.queueBar button[aria-pressed=true]{background:var(--wash);border-color:var(--accent);color:var(--accent)}
.desk{display:grid;align-items:start;grid-template-columns:minmax(0,1fr);gap:1.4rem}
@media(min-width:56.001rem){
  .desk:has(.inspector:not([hidden])){grid-template-columns:minmax(0,1.38fr) minmax(22rem,1fr)}
}
.queue{container-type:inline-size}
.queue .reports,.inspector{background:var(--paper);border-radius:.7rem;border:1px solid var(--line)}
.queue .report{
  grid-template-columns:minmax(0,1fr) auto auto;
  grid-template-areas:"title status peek" "meta id peek";
  gap:.45rem 1rem;padding:1rem 1.15rem;align-items:center
}
.queue .report:first-child{border-radius:.65rem .65rem 0 0}
.queue .report:last-child{border-radius:0 0 .65rem .65rem}
.queue .report:only-child{border-radius:inherit}
.queue .report+.report{border-top:1px solid var(--line)}
.queue .summary{grid-area:title;font-weight:600;font-size:1.01rem;text-wrap:wrap}
.queue .summary a:hover{color:var(--accent)}
.queue .meta{grid-area:meta;gap:.28rem .85rem;font-size:.8rem}
.queue .id{grid-area:id}
.queue .state{grid-area:status;justify-self:end;font-weight:600;font-size:.78rem}
.queue .peek{grid-area:peek;justify-self:end;color:var(--accent);border-color:var(--line)}
.queue .report:hover{background:var(--surface)}
.queue .report.selected{background:var(--wash);box-shadow:inset 4px 0 var(--accent)}
.queue .peek[aria-expanded=true],.desk .peek:hover:not(:disabled){color:var(--paper);background:var(--accent);border-color:var(--accent)}
.compact .report{padding-block:.5rem;row-gap:.2rem}
.compact .summary{font-size:.92rem}
.compact .meta{font-size:.76rem}
.compact .meta:has(.age) time{display:none}
@container(max-width:38rem){
  .queue .report{
    padding-block:.7rem;
    grid-template-areas:"status id peek" "title title title" "meta meta meta";
    padding-inline:.9rem;column-gap:.6rem
  }
  .queue .state{justify-self:start}
  .compact .report{padding-block:.5rem}
  .queue .meta{column-gap:.65rem}
}
@container(max-width:21rem){
  .queue .report{grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"status peek" "title title" "meta meta" "id id"}
  .queue .id{justify-self:start}
}
.inspector{
  position:sticky;top:1rem;max-height:calc(100dvh - 2rem);
  display:flex;flex-direction:column;overflow:hidden;
  box-shadow:0 3px 12px rgb(15 25 55/.05)
}
.previewNav{padding:.75rem 1rem;border-bottom:1px solid var(--line);gap:.55rem;flex:none}
.previewNav button{min-width:2.5rem}
.previewNav span{color:var(--muted);font-variant-numeric:tabular-nums}
.previewNav .closePeek{margin-left:auto}
.previewNav button:disabled{cursor:default;opacity:.5}
.previewBody{padding:clamp(1rem,1.7vw,1.55rem);overflow:auto;overscroll-behavior:contain;overflow-wrap:anywhere}
.previewBody h2{font-size:1.4rem;line-height:1.3;letter-spacing:-.025em}
.previewBody .meta{display:block;margin:.8rem 0 1.2rem;gap:.45rem .85rem}
.previewBody h3{margin:1.3rem 0 .45rem;font-size:.85rem;color:var(--muted)}
.previewBody .details{font-size:.95rem}
.previewBody .button{margin-top:1.5rem;background:var(--ink);border-color:transparent;color:var(--bg)}
.previewBody .button:hover{background:var(--accent);color:var(--paper)}
#overview{margin-top:2rem;scroll-margin-top:1rem}
@media(max-width:56rem){
  body:has(.inspector:not([hidden])){overflow:hidden}
  .wrap:has(.inspector:not([hidden])){pointer-events:none}
  .inspector{
    pointer-events:auto;position:fixed;inset:auto 0 0;z-index:9;border-radius:1rem 1rem 0 0;
    max-height:85dvh;padding-bottom:env(safe-area-inset-bottom);
    box-shadow:0 -8px 32px rgb(0 0 0/.18),0 0 0 100vmax rgb(12 16 26/.38)
  }
  .previewNav{padding:.65rem .9rem;gap:.4rem}
  .previewNav button,.desk button.peek,.queueBar button{min-height:2.75rem}
  .previewBody h2{font-size:1.22rem}
}
@media(max-width:43rem){
  .wrap:has(.refine) .top{align-items:start;padding:.8rem 0 .3rem}
  .wrap:has(.refine) .tag{font-size:.78rem}
  .refine~#results .workbench{gap:.5rem .25rem;font-size:.8rem;padding:.75rem 0 .35rem}
  .refine~#results .ranges{gap:1.25rem}
  .refine #facets,.refine .explorer{margin-inline:.7rem}
  .refine .kinds ul{grid-template-columns:repeat(2,minmax(0,1fr));column-gap:.4rem}
  .queueBar{gap:.5rem .75rem}
  .queueBar h1{font-size:1.4rem}
}
`;
