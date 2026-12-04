import path from 'node:path';
import {homedir} from 'node:os';

export function unquotedProjectText(value){
  if(typeof value!=='string')return '';
  const open=[];
  const unquoted=value.split(/(<\/?(?:cite|blockquote|quote)\b[^>]*>)/iu).map(part=>{
    const tag=/^<(\/?)(cite|blockquote|quote)\b[^>]*>$/iu.exec(part);
    if(!tag)return open.length?' ':part;
    const name=tag[2].toLowerCase();
    if(!tag[1])open.push(name);
    else if(open.at(-1)===name)open.pop();
    return ' ';
  }).join('');
  let fence=null;
  return unquoted.split(/\r?\n/u).filter(line=>{
    const marker=/^\s*(`{3,}|~{3,})/u.exec(line)?.[1][0];
    if(marker){
      if(!fence)fence=marker;
      else if(fence===marker)fence=null;
      return false;
    }
    return !fence&&!/^\s*>/u.test(line);
  }).join('\n');
}

function directoryNames(text){
  const paths=new Set();
  const collect=value=>{
    const expanded=value.startsWith('~/')?path.join(homedir(),value.slice(2)):value;
    if(path.isAbsolute(expanded))paths.add(expanded.replace(/\/+$/u,'')||'/');
  };
  const bare=text.replace(/`([^`\n]+)`|"([^"\n]+)"|'([^'\n]+)'|“([^”\n]+)”|「([^」\n]+)」/gu,
    (whole,...groups)=>{
      const value=groups.slice(0,5).find(value=>value!==undefined)?.trim();
      if(!value||!path.isAbsolute(value)&&!value.startsWith('~/'))return whole;
      collect(value);
      return ' ';
    });
  for(const [value] of bare.matchAll(/(?<![a-zA-Z0-9_.\/@:\\])(?:\/(?!\/)|~\/)[^\s`'"“”‘’「」<>()[\]{}。,，、；;：:!?！？]+/gu))collect(value);
  return paths;
}

const adjacent=/[a-z0-9_.\/\\\p{Pd}]/iu;
function containsName(text,name){
  if(!name||name.length<2)return false;
  for(let at=text.indexOf(name);at!==-1;at=text.indexOf(name,at+name.length)){
    if(!adjacent.test(text[at-1]??'')&&!adjacent.test(text[at+name.length]??''))return true;
  }
  return false;
}

// The model's selector chooses a candidate, never supplies consent. Restrict
// selection to the originating typed text and one unambiguous project.
export function manualProjectIntent({text,directory,exactPathOnly=false,projectLabel,otherProjectLabels=[]}){
  if(typeof text!=='string'||typeof directory!=='string'||!path.isAbsolute(directory))return false;
  const content=unquotedProjectText(text.normalize('NFC'));
  const target=directory.normalize('NFC');
  const paths=directoryNames(content);
  if(paths.size)return paths.size===1&&paths.has(target);
  const name=path.basename(target),label=typeof projectLabel==='string'?projectLabel.normalize('NFC'):undefined;
  return !exactPathOnly&&(containsName(content,name)||containsName(content,label))&&
    !otherProjectLabels.some(other=>other!==name&&other!==label&&containsName(content,other.normalize('NFC')));
}
