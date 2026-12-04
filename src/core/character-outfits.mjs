const assetPath = /^\/assets-local\/[\da-f-]{36}\/(.+)$/i;
const imagePath = /^image\.(png|webp|gif)$/i;

export function frameLayout(asset) {
  if(!asset||typeof asset!=='object'||Array.isArray(asset))return null;
  const {columns=1,rows=1,fps=8}=asset;
  return [columns,rows,fps].every(Number.isInteger)&&columns>=1&&columns<=64&&rows>=1&&rows<=64&&fps>=1&&fps<=60 ? {columns,rows,fps} : null;
}

export function normalizeImportedOutfit(asset) {
  if (!asset || typeof asset.url !== 'string' || asset.url.length > 1024) return null;
  const match = asset.url.match(assetPath);
  if (!match) return null;
  let parts;
  try { parts = match[1].split('/').map(decodeURIComponent); }
  catch { return null; }
  if (parts.some(part => !part || part === '.' || part === '..' || /[/\\%?#\x00-\x1f]/u.test(part))) return null;
  const filename = parts.at(-1);
  const pet = {type: asset.type, url: asset.url};
  if (typeof asset.name === 'string' && asset.name.trim()) pet.name = asset.name.trim().slice(0, 120);
  if (asset.type === 'live2d' && filename.endsWith('.model3.json')) return pet;
  if (asset.type === 'glb' && match[1] === 'model.glb') return pet;
  if (asset.type === 'vrm' && match[1] === 'model.vrm') return pet;
  if (asset.type !== 'frames' || !imagePath.test(match[1])) return null;
  for (const [key, max] of [['columns', 64], ['rows', 64], ['fps', 60]]) {
    const value = asset[key];
    if (!Number.isInteger(value) || value < 1 || value > max) return null;
    pet[key] = value;
  }
  return pet;
}

export function characterOutfits(character) {
  const catalog = new Map();
  for (const outfit of character?.outfits ?? []) {
    if (outfit?.url) catalog.set(outfit.url, outfit);
  }
  if (character?.pet?.url) catalog.set(character.pet.url, character.pet);
  return [...catalog.values()];
}

// A scene can use an owned 3D outfit while the desktop pet wears a frame animation.
export function sceneOutfit(character) {
  return character?.pet?.type === 'glb' ? character.pet : characterOutfits(character).reverse().find(asset=>asset.type==='glb');
}
