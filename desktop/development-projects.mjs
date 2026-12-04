import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {validNavigationId} from '../src/shared/management-destination.mjs';

const denied = (status = 0) => ({ok:false,status});
const known = (input, keys) => input && typeof input === 'object' && !Array.isArray(input) &&
  Object.keys(input).every(key => keys.includes(key));

function resultFor(result, characterId) {
  if (result?.characterId !== characterId || !Number.isSafeInteger(result.version) || result.version < 0 || !Array.isArray(result.projects)) throw new Error('Invalid development project response');
  const projects = result.projects.map(project => {
    if (typeof project?.id !== 'string' || !project.id || typeof project.label !== 'string' || typeof project.directory !== 'string' || !path.isAbsolute(project.directory)) throw new Error('Invalid development project');
    return {id:project.id,label:project.label,directory:project.directory};
  });
  if (new Set(projects.map(project => project.id)).size !== projects.length) throw new Error('Duplicate development project');
  return {characterId,version:result.version,projects};
}

export function createDevelopmentProjectsHandler({applicationFrame,api,dialog,nativeAvailable}) {
  const selections = new WeakMap();
  const openPickers = new WeakSet();
  return async (event, input) => {
    let owner;
    try { owner = applicationFrame(event); } catch { return denied(403); }
    if (!nativeAvailable()) return denied(403);
    if (!known(input, ['action','characterId','expectedVersion','projectIds']) || !validNavigationId(input.characterId) || /[\\/]/.test(input.characterId) || ['.','..'].includes(input.characterId)) return denied(400);
    const {action, characterId} = input;
    const route = `/characters/${encodeURIComponent(characterId)}/development-projects`;
    const read = async () => resultFor(await api(route, undefined, {redirect:'error'}), characterId);
    const frame = event.senderFrame;
    try {
      if (action === 'read' && known(input, ['action','characterId'])) {
        const value = await read();
        applicationFrame(event);
        return {ok:true,value};
      }
      if (action === 'choose' && known(input, ['action','characterId'])) {
        if (openPickers.has(frame)) return denied(409);
        openPickers.add(frame);
        try {
          const picked = await dialog.showOpenDialog(owner, {title:'选择开发项目目录',properties:['openDirectory']});
          applicationFrame(event);
          if (picked.canceled) return {ok:true,value:null};
          const directory = picked.filePaths[0];
          if (picked.filePaths.length !== 1 || typeof directory !== 'string' || !path.isAbsolute(directory)) return denied(400);
          const id = `picked_${randomUUID()}`;
          const project = {id,directory,label:path.basename(directory) || directory};
          if (!selections.has(frame)) selections.set(frame, new Map());
          selections.get(frame).set(id, {characterId,project});
          return {ok:true,value:project};
        } finally { openPickers.delete(frame); }
      }
      const {projectIds, expectedVersion} = input;
      if (action !== 'save' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || !Array.isArray(projectIds) || projectIds.some(id => typeof id !== 'string' || !id) || new Set(projectIds).size !== projectIds.length) return denied(400);
      const current = await read();
      if (current.version !== expectedVersion) return denied(409);
      const byId = new Map(current.projects.map(project => [project.id, project]));
      const picked = selections.get(frame);
      const entries = projectIds.map(id => byId.get(id) ?? (picked?.get(id)?.characterId === characterId ? picked.get(id).project : undefined));
      if (entries.some(project => !project)) return denied(400);
      applicationFrame(event);
      const projects = entries.map(({label,directory}) => ({label,directory}));
      const result = resultFor(await api(route, {expectedVersion,projects}, {method:'PATCH',redirect:'error'}), characterId);
      if (result.version <= expectedVersion || result.projects.length !== projects.length) return denied();
      applicationFrame(event);
      for (const [id, selection] of picked ?? []) if (selection.characterId === characterId) picked.delete(id);
      return {ok:true,value:result};
    } catch (error) {
      return denied(Number(error?.status) || 0);
    }
  };
}
