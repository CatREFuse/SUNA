// Declarative pet renderer extension. SUNA owns the character inputs and the canvas output.
export function activate({config}) {
  if(config.arona===config.plana)throw Error('请选择两位不同的角色');
}
