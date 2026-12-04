import MarkdownIt from 'markdown-it';

const options={html:false,breaks:true,linkify:true,typographer:false};
const markdown=new MarkdownIt(options);
// The communication modal retains plain text except for web links.
const plain=new MarkdownIt(options);
plain.disable(['emphasis','strikethrough','entity','escape']);
plain.renderer.rules.code_inline=(tokens,index)=>plain.utils.escapeHtml(tokens[index].markup+tokens[index].content+tokens[index].markup);

// Boxicons GlobeAlt, matching the existing icon family.
const globe='<svg class="message-link-globe" aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="currentColor"><path d="m12,2C6.49,2,2,6.49,2,12s4.49,10,10,10,10-4.49,10-10S17.51,2,12,2Zm7.93,9h-2.95c-.11-2.44-.62-4.58-1.42-6.15,2.34,1.17,4.03,3.45,4.37,6.15Zm-7.93,9c-1.14,0-2.75-2.7-2.97-7h5.94c-.22,4.3-1.84,7-2.97,7Zm-2.97-9c.22-4.3,1.84-7,2.97-7s2.75,2.7,2.97,7h-5.94Zm-.59-6.15c-.79,1.58-1.31,3.71-1.42,6.15h-2.95c.34-2.7,2.03-4.98,4.37-6.15Zm-4.37,8.15h2.95c.11,2.44.62,4.58,1.42,6.15-2.34-1.17-4.03-3.45-4.37-6.15Zm11.49,6.15c.79-1.58,1.31-3.71,1.42-6.15h2.95c-.34,2.7-2.03,4.98-4.37,6.15Z"/></svg>';
function validateWebLink(value) {
  if(!/^https?:\/\//i.test(value))return false;
  try {
    const url=new URL(value);
    return !url.username&&!url.password;
  } catch {return false;}
}

const matcher=new MarkdownIt().linkify;
matcher.set({fuzzyLink:true,fuzzyEmail:false});
const boundaryText=text=>text.replace(/([\p{Script=Han}])(?=https?:\/\/|(?:[a-z0-9-]+\.)+[a-z]{2,})/giu,han=>' '.repeat(han.length));

for(const renderer of [markdown,plain]){
  // Message media uses explicit attachment blocks, never Markdown images.
  renderer.disable('image');
  // The inline shortcut would link explicit URLs before excluding literal
  // markup and nested scheme strings. We use the core plain-text pass instead.
  renderer.inline.ruler.disable(['linkify']);
  renderer.inline.ruler.before('link','message_literal_markup',(state,silent)=>{
    const start=state.src[state.pos];
    if(start!=='!'&&start!=='<')return false;
    const literal=/^(?:!\[[^\]\r\n]*\]\([^\r\n]*?\)|<\/?[a-zA-Z][a-zA-Z0-9-]*(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>)/.exec(state.src.slice(state.pos));
    if(!literal)return false;
    if(!silent)state.push('message_literal_markup','',0).content=literal[0];
    state.pos+=literal[0].length;
    return true;
  });
  renderer.renderer.rules.message_literal_markup=(tokens,index)=>renderer.utils.escapeHtml(tokens[index].content);
  renderer.validateLink=validateWebLink;
  renderer.linkify.test=text=>matcher.test(text)||matcher.test(boundaryText(text));
  renderer.linkify.match=text=>{
    // Preserve source offsets. A bare ASCII domain can directly follow Chinese
    // prose, while explicit URLs and Unicode paths retain their original match.
    const boundary=boundaryText(text);
    const primary=matcher.match(text)??[];
    const overlaps=(a,b)=>a.index<b.lastIndex&&b.index<a.lastIndex;
    const nearby=boundary===text?[]:(matcher.match(boundary)??[]).filter(value=>
      !primary.some(other=>overlaps(value,other)&&(other.schema||other.index>=value.index)));
    const exact=primary.filter(value=>value.schema||!nearby.some(other=>overlaps(value,other)));
    const protectedRanges=[...text.matchAll(/<[^<>\r\n]*>|!?\[[^\]\r\n]*\]\([^\r\n]*?\)/g)];
    return [...exact,...nearby].sort((a,b)=>a.index-b.index).filter(value=>{
      if(protectedRanges.some(range=>value.index<range.index+range[0].length&&value.lastIndex>range.index))return false;
      const prefix=text.slice(0,value.index);
      // Do not expose a shortened host when the complete authority is malformed
      // or contains credentials that prevented the matcher from consuming it.
      if(/^(?:[@\\]|:[^\s，。；、！？（）“”「」<>])/.test(text.slice(value.lastIndex)))return false;
      if(/[a-z][a-z0-9+.-]*:[^\s，。；、！？（）“”「」<>]*$/i.test(prefix)||/[\/@]$/.test(prefix))return false;
      if(value.schema==='')value.url='https://'+value.url.replace(/^http:\/\//,'');
      return validateWebLink(value.url);
    });
  };
  renderer.renderer.rules.link_open=(tokens,index,opts,_env,html)=>{
    const token=tokens[index];
    token.attrSet('class','message-web-link');
    token.attrSet('target','_blank');
    token.attrSet('rel','noopener noreferrer');
    return html.renderToken(tokens,index,opts)+globe;
  };
}

export const renderPlainMessageText=value=>plain.renderInline(String(value??''));

// A window may remount the same visible rows. Keep only a bounded amount of
// ordinary text in memory, and never persist this presentation cache.
const rendered = new Map();
let retainedChars = 0;
const maxChars = 128 * 1024;

export function renderMessageText(value) {
  const text = String(value ?? '');
  const hit = rendered.get(text);
  if (hit !== undefined) {
    rendered.delete(text);
    rendered.set(text, hit);
    return hit;
  }
  const html = markdown.render(text);
  const size = text.length + html.length;
  if (size <= maxChars) {
    while (rendered.size >= 256 || retainedChars + size > maxChars) {
      const oldest = rendered.keys().next().value;
      retainedChars -= oldest.length + rendered.get(oldest).length;
      rendered.delete(oldest);
    }
    rendered.set(text, html);
    retainedChars += size;
  }
  return html;
}
