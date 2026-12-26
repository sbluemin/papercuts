// Review controls share the inbox palette and leave the report detail editor untouched.
export const reviewCss = `
.reviewQueues{border-block:1px solid var(--line);margin-bottom:.6rem;font-size:.9rem}
.reviewQueues summary{
  display:flex;align-items:center;gap:.7rem;cursor:pointer;list-style:none;
  min-height:2.9rem;font-weight:600;padding:.5rem .2rem
}
.reviewQueues summary::-webkit-details-marker{display:none}
.reviewQueues summary::before{
  content:"";width:.42rem;height:.42rem;border:solid currentColor;
  border-width:0 2px 2px 0;transform:rotate(-45deg)
}
.reviewQueues[open] summary::before{transform:translateY(-2px) rotate(45deg)}
.reviewQueues[open] summary,.reviewQueues summary:hover{color:var(--accent)}
.reviewQueues nav{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));margin-bottom:.75rem;gap:.55rem}
.reviewQueues nav a{
  display:flex;align-items:center;gap:.75rem;background:var(--paper);border:1px solid var(--line);
  padding:.6rem .9rem;border-radius:.45rem;line-height:1.35;text-decoration:none;overflow-wrap:anywhere
}
.reviewQueues nav strong{order:-1;font-size:1.35rem;letter-spacing:-.025em;font-variant-numeric:tabular-nums;color:var(--accent)}
.reviewQueues nav a:hover,.reviewQueues nav a[aria-current]{border-color:var(--accent);background:var(--wash)}
.savedViews{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:.25rem .5rem}
.savedViews .saveView{grid-column:1/-1;justify-self:start;padding:.35rem .75rem;font-size:.85rem}
.savedViews a{display:flex;align-items:center;min-height:2.75rem;overflow-wrap:anywhere;text-decoration:none;unicode-bidi:plaintext}
.savedViews a:hover,.savedViews a[aria-current]{color:var(--accent);text-decoration:underline}
.savedViews .removeView{width:2.75rem;padding:0;border-color:transparent;font-size:1.25rem;color:var(--muted)}
.savedViews .removeView:hover:not(:disabled){background:var(--regressed);border-color:transparent;color:var(--paper)}
.viewHint{margin:.45rem 0 .85rem;font-size:.8rem;color:var(--muted)}
.viewHint:empty,.reviewReceipt:empty,.reviewMessage:empty{display:none}

.previewBody:has(.quickReview){scroll-padding-block:1rem}
.previewBody:has(.quickReview) .meta{margin:.5rem 0 1rem}
.quickReview{
  display:grid;grid-template-columns:minmax(0,1fr);gap:.6rem;
  padding:1rem 0;border-block:1px solid var(--line)
}
.quickReview label{display:grid;align-items:center;gap:.3rem;font-size:.875rem;font-weight:600}
.quickReview label:first-child{grid-template-columns:auto minmax(0,10rem);justify-content:space-between;gap:1rem}
.quickReview :is(input,select){
  width:100%;min-width:0;min-height:2.75rem;padding:.5rem .65rem;border:1px solid var(--hairline-strong);
  background:var(--bg);color:var(--ink);border-radius:.4rem;font:400 1rem/1.4 var(--sans)
}
.quickReview :is(input,select):focus{border-color:var(--focus);outline:2px solid var(--focus);outline-offset:1px}
.quickReview .noteMeter{color:var(--muted);font-size:.8rem;font-variant-numeric:tabular-nums;margin-top:-.3rem}
.reviewActions{display:flex;align-items:center;flex-wrap:wrap;gap:.45rem}
.reviewActions button{padding:.45rem .85rem;font-weight:600;transition:none}
.reviewActions .saveReview{color:var(--accent);border-color:currentColor}
.reviewActions .advance{color:var(--paper);background:var(--accent);border-color:transparent}
.reviewActions .discard{margin-left:auto;background:none;color:var(--muted);border-color:transparent;font-weight:500}
.reviewActions .discard:hover:not(:disabled){background:var(--surface);color:var(--ink);border-color:var(--line)}
.reviewActions button:disabled,.savedViews button:disabled{cursor:default;opacity:1;color:var(--muted);border-color:var(--line);background:var(--bg)}
.reviewActions .discard:disabled{background:none;border-color:transparent}
.quickReview:has(input[aria-invalid=true]) .noteMeter,.quickReview .reviewMessage:is([data-state=conflict],[data-state=error]){color:var(--regressed)}
.quickReview input[aria-invalid=true]{border-color:var(--regressed)}
.reviewMessage,.reviewReceipt{font-size:.86rem;font-weight:550;overflow-wrap:anywhere;line-height:1.45}
.reviewMessage{margin:0;color:var(--status-reviewing)}
.reviewMessage[data-state=saved],.reviewReceipt{color:var(--status-resolved)}
.reviewReceipt{margin:0 0 .85rem;padding:.55rem .8rem;background:var(--paper);border-left:3px solid currentColor}
.previewBody:has(.quickReview) .button{background:transparent;color:var(--ink);border-color:var(--hairline-strong)}
.previewBody:has(.quickReview) .button:hover{background:var(--ink);color:var(--paper)}
.queue .selected .summary{color:var(--accent)}
.queue .report:focus-within{outline:2px solid var(--focus);outline-offset:-2px}
.desk.compact .summary{font-size:.95rem}
.desk.compact .meta{font-size:.8rem}
.previewNav :is(.prevPeek,.nextPeek){font-size:1.1rem;line-height:1.1}
@media(min-width:56.001rem){
  .reviewQueues[open]{padding-bottom:.65rem;margin-bottom:.25rem}
  .reviewQueues nav a{padding-block:.4rem}
  .savedViews{grid-template-columns:auto minmax(0,max-content) auto;justify-content:start;column-gap:.65rem}
  .savedViews .saveView{grid-column:1}
  .savedViews a{grid-column:2}
  .viewHint{margin:0;max-width:23rem}
  .reviewQueues+.queueBar{padding:.5rem 0 .75rem}
  .previewBody:has(.quickReview){padding-block:1rem}
  .quickReview{padding-block:.75rem}
}
@media(max-width:56rem),(pointer:coarse){
  .previewNav button,.desk button.peek,.queueBar button{min-height:2.75rem;min-width:2.75rem}
  .queueBar a,.refine~#results .workbench a,.refine~#results .modes a{min-height:2.75rem;display:inline-flex;align-items:center}
  .queue .summary a{padding:.4rem 0;margin:-.3rem 0}
}
@media(max-width:56rem){
  .inspector:has(.quickReview){height:85dvh}
  .previewBody:has(.quickReview){padding:1rem max(1rem,env(safe-area-inset-right)) 1.5rem max(1rem,env(safe-area-inset-left))}
  .previewBody:has(.quickReview) .meta{margin-bottom:.75rem}
  .quickReview{padding-block:.75rem}
  .reviewActions button{padding-inline:.7rem}
  .reviewReceipt:not(:empty):has(~.desk .inspector:not([hidden])){
    position:fixed;z-index:10;inset:auto .75rem calc(85dvh + .5rem);margin:0;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis;border-radius:.35rem
  }
}
@media(max-width:43rem){
  .reviewQueues nav{grid-template-columns:minmax(0,1fr);gap:.35rem}
  .reviewQueues nav a{min-height:2.85rem;padding:.4rem .7rem}
  .reviewQueues nav strong{font-size:1.1rem;min-width:2ch;text-align:right}
  .reviewQueues .saveView{width:100%}
}
@media(max-width:23rem){
  .reviewActions{gap:.3rem}
  .reviewActions button{padding-inline:.55rem;font-size:.83rem}
}
@media(forced-colors:active){
  .queue .report.selected,.reviewQueues nav a[aria-current]{outline:2px solid Highlight;outline-offset:-2px}
  .reviewActions button:disabled{color:GrayText}
}
`;
