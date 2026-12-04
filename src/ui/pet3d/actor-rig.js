// A displayed model may keep its original twists and finger bones below the motion rig.
export function drivenAncestor(asset, joint) {
  const ids=asset.parser.json.asset.extras.avatarHumanoid;
  const driven=new Set(Object.values(ids));
  for(let node=joint;node;node=node.parent){
    const id=asset.parser.associations.get(node)?.nodes;
    if(driven.has(id))return id;
  }
}
export const shoeMaterial = name => name==='mat_plana_CH0306_Body_f3d'||name==='tex_c_shoes';
