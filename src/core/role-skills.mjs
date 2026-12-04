const limit = 64;
const mcpId=/^mcp:[a-f0-9]{64}$/;
const mcpStatuses=new Set(['configured','disabled','unavailable']);
const skillId = /^skill:[a-f0-9]{64}$/;
const unavailable = () => ({ status: 'unavailable', items: [] });

function error(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}

export function createRoleSkillSettings({ read, put, assertMember, getCatalog, changed }) {
  const saved = characterId => read('role-skills', characterId);
  const selection = characterId => saved(characterId)?.enabledIds ?? [];
  const view = (characterId, catalog, record = saved(characterId)) => {
    const enabled = new Set(record?.enabledIds);
    return {
      characterId,
      version: record?.version ?? 0,
      status: catalog.status,
      items: catalog.items.map(item => item.kind==='mcp'?item:{ ...item, enabled: item.builtin === true || enabled.has(item.id) }),
    };
  };

  async function catalog() {
    try {
      const result = await getCatalog();
      if (result?.status !== 'ready' || !Array.isArray(result.items)) return unavailable();
      const ids = new Set();
      const items = result.items.map(({ id, kind, name, description, builtin, status, scope }) => {
        if(typeof id!=='string'||ids.has(id))throw new Error('Invalid skill catalog');
        ids.add(id);
        if(kind==='mcp'){
          if(!mcpId.test(id)||typeof name!=='string'||!(/^[A-Za-z0-9_-]{1,32}$/u.test(name))||
            scope!=='runtime'||!mcpStatuses.has(status))throw new Error('Invalid MCP catalog');
          return {id,kind,name,description:'',status,scope};
        }
        if(kind!=='skill'||!skillId.test(id)||typeof name!=='string'||!(/^[a-z0-9][a-z0-9-]{0,63}$/.test(name))||
          typeof description!=='string'||description.length>640)throw new Error('Invalid skill catalog');
        return {id,kind,name,description,...(builtin===true?{builtin:true}:{})};
      });
      if(items.filter(item=>item.kind==='skill'&&!item.builtin).length>limit||
        items.filter(item=>item.kind==='skill'&&item.builtin).length>limit)return unavailable();
      return { status: 'ready', items };
    } catch {
      return unavailable();
    }
  }

  return {
    selection,
    async get(conversationId, characterId) {
      assertMember(conversationId, characterId);
      const current = await catalog();
      assertMember(conversationId, characterId);
      return view(characterId, current);
    },
    async set(conversationId, characterId, input) {
      assertMember(conversationId, characterId);
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
          Object.keys(input).some(key => !['id', 'enabled', 'expectedVersion'].includes(key)) ||
          typeof input.id !== 'string' || !skillId.test(input.id) || typeof input.enabled !== 'boolean' ||
          !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) {
        throw error('ROLE_SKILL_INVALID', '技能设置无效', 400);
      }
      const current = await catalog();
      assertMember(conversationId, characterId);
      const old = saved(characterId);
      if ((old?.version ?? 0) !== input.expectedVersion) {
        throw error('VERSION_CONFLICT', '技能设置已更新，请刷新后重试', 409);
      }
      if (current.status !== 'ready') throw error('ROLE_SKILLS_UNAVAILABLE', '当前无法读取技能', 503);
      const item = current.items.find(item => item.id === input.id);
      if (item?.builtin) throw error('ROLE_SKILL_READ_ONLY', '内置技能自动提供', 409);
      if (!item) throw error('ROLE_SKILL_UNAVAILABLE', '该技能已不可用，请刷新', 409);
      const enabled = new Set(old?.enabledIds);
      if (enabled.has(input.id) === input.enabled) return view(characterId, current, old);
      if (input.enabled) enabled.add(input.id);
      else enabled.delete(input.id);
      // A removed installation should not consume a slot or automatically
      // re-enable if the user changes other selections while it is absent.
      const enabledIds = current.items.filter(item => item.kind==='skill' && !item.builtin && enabled.has(item.id)).map(item => item.id);
      const record = put('role-skills', characterId, { enabledIds }, old?.version);
      changed();
      return view(characterId, current, record);
    },
  };
}
