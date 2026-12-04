import {pinyin} from 'pinyin-pro';

// Wake words are user text, never regular expressions or authority claims.
const fold = value => value.replace(/[A-Z]/g, char => char.toLowerCase());
const onlyHan = /^\p{Script=Han}+$/u;
const plainPinyin = /^[a-z]+$/u;
const latinWord = '[\\p{Script=Latin}\\p{Mark}]+';
const wordJoin = "[ \\t'’]+";
const latinBoundary = '[\\p{Script=Latin}\\p{Mark}\\p{Number}_]';
const latinRun = new RegExp(`(?<!${latinBoundary})${latinWord}(?:${wordJoin}${latinWord})*(?!${latinBoundary})`, 'gu');
const latinPhrase = new RegExp(`^${latinWord}(?:${wordJoin}${latinWord})*$`, 'u');
const splitLatin = new RegExp(wordJoin, 'u');
function invalid(){throw Object.assign(new Error('群聊唤醒词格式无效'),{code:'INVALID_GROUP_WAKE_WORDS'});}
export function normalizeGroupWakeWords(value){
  if(typeof value!=='string'&&!Array.isArray(value))invalid();
  const inputs=typeof value==='string'?[value]:value;
  if(inputs.some(item=>typeof item!=='string')||inputs.reduce((n,item)=>n+item.length,0)>4096)invalid();
  const seen=new Set(),words=[];
  for(const input of inputs){
    if(/[\u0000-\u001f\u007f-\u009f]/u.test(input))invalid();
    for(const part of input.split(/[,，]/u)){
      const word=part.trim();if(!word)continue;
      if([...word].length>64)invalid();
      const key=fold(word);if(seen.has(key))continue;seen.add(key);words.push(word);
      if(words.length>32)invalid();
    }
  }
  return words;
}
function cleanSegments(segments){
  // Remove CQ metadata even when a transport incorrectly wraps it in a text segment.
  return Array.isArray(segments)?segments.filter(value=>typeof value==='string').flatMap(value=>value.split(/\[CQ:[^\]]*\]/g)):[];
}

function foldPinyin(value){
  return value.toLowerCase().normalize('NFD').replace(/u\u0308/gu,'v').replace(/[\u0300\u0301\u0304\u030c]/gu,'');
}

function latinSyllables(value){
  return value.split(splitLatin).map(foldPinyin);
}

function hanSyllables(value){
  return pinyin(value,{type:'array',toneType:'none',v:true});
}

function wakePronunciation(word){
  if(onlyHan.test(word)){
    const syllables=hanSyllables(word);
    if(syllables.length>=2&&syllables.every(value=>plainPinyin.test(value)))return {syllables,han:true};
  }else if(latinPhrase.test(word)){
    const syllables=latinSyllables(word);
    if(syllables.every(value=>plainPinyin.test(value)))return {syllables,han:false};
  }
  return null;
}

function containsCompactSyllables(syllables,compact){
  for(let start=0;start<syllables.length;start++){
    let joined='';
    for(let position=start;position<syllables.length;position++){
      joined+=syllables[position];
      if(joined===compact)return true;
      if(!compact.startsWith(joined))break;
    }
  }
  return false;
}

function matchingGroupWords(conversation,characters,textSegments,speechSegments,verifiedSpeech){
  const text=cleanSegments(textSegments),speech=cleanSegments(speechSegments);
  const literal=[...text,...speech].map(fold);
  const candidates=(characters??[]).filter(person=>conversation.participantIds?.includes(person.id)).map(person=>({
    id:person.id,
    words:[person.name,...(person.groupWakeWords??[])].filter(word=>typeof word==='string'&&word).map(word=>({word,exact:literal.some(value=>value.includes(fold(word)))})),
  }));
  const exactIds=new Set(candidates.filter(person=>person.words.some(word=>word.exact)).map(person=>person.id));
  if(exactIds.size===candidates.length)return candidates.map(person=>person.id);

  // Script runs prevent digits, punctuation, segments, and nested CQ from joining syllables.
  const spoken=verifiedSpeech?speech.flatMap(segment=>[...segment.matchAll(/\p{Script=Han}+/gu)].map(match=>hanSyllables(match[0]))):[];
  const written=[...text,...(verifiedSpeech?speech:[])].flatMap(segment=>[...segment.matchAll(latinRun)].map(match=>latinSyllables(match[0])));
  if(!spoken.length&&!written.length)return [...exactIds];

  const searchable=run=>({syllables:run,sequence:` ${run.join(' ')} `});
  const spokenRuns=spoken.map(searchable),writtenRuns=written.map(searchable);

  const pronunciations=new Map();
  for(const {words} of candidates)for(const {word} of words)if(!pronunciations.has(word))pronunciations.set(word,wakePronunciation(word));
  const exactSounds=new Set(candidates.flatMap(({words})=>words.filter(({exact})=>exact).map(({word})=>pronunciations.get(word)?.syllables.join('')).filter(Boolean)));
  function phonetic(word){
    const pronunciation=pronunciations.get(word);
    if(!pronunciation)return false;
    const {syllables,han}=pronunciation, compact=syllables.join('');
    // An exact spelling disambiguates roles sharing a pronunciation.
    if(exactSounds.has(compact))return false;
    const sequence=` ${syllables.join(' ')} `;
    const wholeSequence=run=>run.sequence.includes(sequence);
    return writtenRuns.some(run=>wholeSequence(run)||run.syllables.includes(compact))||
      spokenRuns.some(run=>!han&&syllables.length===1?containsCompactSyllables(run.syllables,compact):wholeSequence(run));
  }
  return candidates.filter(person=>exactIds.has(person.id)||person.words.some(({word})=>phonetic(word))).map(person=>person.id);
}

function isQqGroup(conversation){
  return conversation?.kind==='group'&&conversation.channel==='onebot'&&conversation.channelTarget?.platform==='qq';
}

export function matchingWakeCharacterIds({conversation,characters,textSegments,speechSegments,verifiedSpeech=false,senderType='human',sourceType}={}){
  if(conversation?.kind!=='group'||senderType!=='human'||['plugin','ttm','event-message','hook-message','system','internal'].includes(sourceType))return [];
  return matchingGroupWords(conversation,characters,textSegments,speechSegments,verifiedSpeech&&isQqGroup(conversation));
}
/** Called only with the host-verified transcript from a received QQ record. */
export function matchingRoleVoiceCharacterIds({conversation,characters,transcript,speakerId}={}){
  if(!isQqGroup(conversation)||
     !conversation.participantIds?.includes(speakerId))return [];
  const bound=(characters??[]).filter(person=>person.accounts?.some(binding=>
    binding.channel===conversation.channel&&binding.platform==='qq'&&binding.accountId&&binding.userId));
  return matchingGroupWords(conversation,bound,[],[transcript],true).filter(id=>id!==speakerId);
}
