/** Grok's keyboard/pointer focus policy, independent of any component lifecycle. */
export function installInputMode(document){
 const root=document.documentElement;
 const keyboard=event=>{if(['Tab','Escape','Home','End'].includes(event.key)||event.shiftKey&&event.key==='F10'||(event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k'||(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)&&!event.target?.closest?.('input,textarea,[contenteditable]')))root.classList.add('keyboard')};
 const pointer=()=>root.classList.remove('keyboard');
 document.addEventListener('keydown',keyboard,true);document.addEventListener('pointerdown',pointer,true);
 return ()=>{document.removeEventListener('keydown',keyboard,true);document.removeEventListener('pointerdown',pointer,true)};
}
