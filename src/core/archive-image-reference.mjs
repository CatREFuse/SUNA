const storedImage=/^([a-f0-9]{64}\.(?:png|jpg|gif|webp))$/;

export function archivedImageFile(ref) {
  if(typeof ref!=='string')return;
  for(const prefix of ['suna-media://','/media-local/']){
    if(ref.startsWith(prefix))return storedImage.exec(ref.slice(prefix.length))?.[1];
  }
}

export function archivedImageReference(url) {
  const file=typeof url==='string'&&url.startsWith('/media-local/')&&archivedImageFile(url);
  if(file)return 'suna-media://'+file;
}
