const sections = ['characters', 'channels', 'plugins', 'settings'];
const settingsTabs = ['appearance', 'model', 'model-scheduling', 'search', 'screen', 'permissions', 'runtime', 'hooks', 'behavior', 'background', 'group', 'prompts', 'developer'];
const ownershipFields = ['characterId', 'accountId', 'conversationId'];
const permissionFields = ['permissionTool', 'permissionAccountId', 'permissionConversationId'];

export function validNavigationId(value) {
  return typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 200
    && !/[\x00-\x1f\x7f]/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
}

// IPC and browser frames may supply plain records from another realm.
function checkRecord(input, fields, message) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(message);
  const proto = Object.getPrototypeOf(input);
  const ctor = proto && Object.getOwnPropertyDescriptor(proto, 'constructor')?.value;
  const plain = proto === null || (Object.getPrototypeOf(proto) === null && typeof ctor === 'function'
    && ctor.prototype === proto && Function.prototype.toString.call(ctor) === 'function Object() { [native code] }');
  if (!plain || Reflect.ownKeys(input).some(key => typeof key !== 'string' || !fields.includes(key)
    || !Object.hasOwn(Object.getOwnPropertyDescriptor(input, key), 'value'))) throw new Error(message);
}

function addIds(target, input, fields, message) {
  for (const field of fields) {
    if (input[field] === undefined) continue;
    if (!validNavigationId(input[field])) throw new Error(message);
    target[field] = input[field];
  }
}

function addRequestId(target, requestId) {
  if (requestId === undefined) return;
  if (!Number.isSafeInteger(requestId) || requestId < 1) throw new Error('管理导航请求序号无效');
  target.requestId = requestId;
}

export function settingsDestination(input = {}, characterId) {
  checkRecord(input, ['tab', 'characterId', 'scope', 'name', ...permissionFields], '设置目标无效');
  const target = {};
  if (input.tab !== undefined) {
    if (!settingsTabs.includes(input.tab)) throw new Error('设置页面无效');
    target.tab = input.tab;
  }
  addIds(target, input, ['characterId'], '角色标识无效');
  if (target.characterId === undefined && characterId !== undefined) target.characterId = characterId;
  if (target.characterId) target.tab ??= 'prompts';
  if (input.scope !== undefined) {
    if (!['runtime', 'worker', 'tool'].includes(input.scope)) throw new Error('提示词类型无效');
    target.scope = input.scope;
  }
  addIds(target, input, ['name'], '提示词名称无效');
  addIds(target, input, permissionFields, '权限目标无效');
  if (target.tab !== 'screen' && permissionFields.some(field => target[field] !== undefined)) target.tab = 'permissions';
  return target;
}

export function roleSettingsDestination(input, { delivery = false } = {}) {
  const fields = ['characterId', 'tab', 'tool', 'accountId', 'conversationId'];
  checkRecord(input, delivery ? [...fields, 'requestId'] : fields, '角色权限目标无效');
  if (!Object.hasOwn(input, 'characterId') || !Object.hasOwn(input, 'tab')
    || !validNavigationId(input.characterId) || input.tab !== 'permissions') throw new Error('角色权限目标无效');
  const role = { characterId: input.characterId, tab: 'permissions' };
  addIds(role, input, ['tool', 'accountId', 'conversationId'], '角色权限目标无效');
  if (delivery) addRequestId(role, input.requestId);
  return role;
}

export function legacyRoleSettingsDestination(settings) {
  if (!['permissions', 'screen'].includes(settings.tab)) return null;
  return roleSettingsDestination({
    characterId: settings.characterId, tab: 'permissions',
    tool: settings.tab === 'screen' ? 'screenshot' : settings.permissionTool,
    accountId: settings.permissionAccountId, conversationId: settings.permissionConversationId,
  });
}

// A request has no sequence number. A delivered target can carry the sender's sequence.
export function managementDestination(input = { section: 'characters' }, { delivery = false } = {}) {
  const fields = ['section', ...ownershipFields, 'settingsTarget', 'roleSettingsTarget'];
  checkRecord(input, delivery ? [...fields, 'requestId'] : fields, '管理目标无效');
  if (!sections.includes(input.section)) throw new Error('管理页面无效');
  const result = { section: input.section };
  addIds(result, input, ownershipFields, '管理目标标识无效');
  if (delivery) addRequestId(result, input.requestId);
  if (input.roleSettingsTarget !== undefined) {
    if (input.section !== 'characters') throw new Error('角色权限目标不属于当前管理页');
    const role = roleSettingsDestination(input.roleSettingsTarget, { delivery });
    if (result.characterId && result.characterId !== role.characterId) throw new Error('角色目标不一致');
    result.characterId = role.characterId;
    result.roleSettingsTarget = role;
  }
  if (input.settingsTarget !== undefined || (result.section === 'settings' && result.characterId)) {
    if (input.section !== 'settings') throw new Error('设置目标不属于当前管理页');
    // Older management links put the settings role on the outer target.
    const settings = settingsDestination(input.settingsTarget, result.characterId);
    const role = legacyRoleSettingsDestination(settings);
    if (role) {
      if (ownershipFields.some(field => result[field] !== undefined && result[field] !== role[field])) throw new Error('权限目标不一致');
      const migrated = { section: 'characters', characterId: role.characterId, roleSettingsTarget: role };
      if (delivery) addRequestId(migrated, input.requestId);
      return migrated;
    }
    if (result.characterId && settings.characterId && result.characterId !== settings.characterId) throw new Error('角色目标不一致');
    result.settingsTarget = settings;
  }
  if (result.section === 'channels' && result.conversationId && !result.accountId) throw new Error('频道会话需要明确账号');
  return result;
}
