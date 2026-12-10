import { basename, isAbsolute } from 'node:path';
import { checkId, checkOperation } from './qq-outbound.js';

const fieldTypes = {
  group_id: 'id', user_id: 'id', duration: 'seconds', category_id: 'number', mask: 'number', status: 'number', ext_status: 'number', battery_status: 'number', enable: 'boolean', reject_add_request: 'boolean',
  is_dismiss: 'boolean', card: 'text', group_name: 'text', special_title: 'text', remark: 'text', times: 'likes',
  file: 'text', nickname: 'text', personal_note: 'text', name: 'text', file_id: 'text', folder_id: 'text', new_name: 'text',
  parent_directory: 'text', target_directory: 'text', current_parent_directory: 'text', new_folder_name: 'text',
  album_id: 'text', desc: 'text', content: 'text', notice_id: 'text',
} as const;

export const managementActions = {
  set_group_kick: { required: ['group_id', 'user_id'], optional: ['reject_add_request'] },
  set_group_ban: { required: ['group_id', 'user_id', 'duration'] },
  set_group_whole_ban: { required: ['group_id', 'enable'] },
  set_group_admin: { required: ['group_id', 'user_id', 'enable'] },
  set_group_card: { required: ['group_id', 'user_id', 'card'] },
  set_group_name: { required: ['group_id', 'group_name'] },
  set_group_leave: { required: ['group_id'], optional: ['is_dismiss'] },
  set_group_special_title: { required: ['group_id', 'user_id', 'special_title'] },
  set_group_remark: { required: ['group_id', 'remark'] },
  send_group_sign: { required: ['group_id'] },
  _send_group_notice: { required: ['group_id', 'content'] },
  _delete_group_notice: { required: ['group_id', 'notice_id'] },
  send_like: { required: ['user_id'], optional: ['times'] },
  set_friend_remark: { required: ['user_id', 'remark'] },
  delete_friend: { required: ['user_id'] },
  create_group_file_folder: { required: ['group_id', 'name'] },
  delete_group_folder: { required: ['group_id', 'folder_id'] },
  rename_group_file_folder: { required: ['group_id', 'folder_id', 'new_folder_name'] },
  move_group_file: { required: ['group_id', 'file_id', 'parent_directory', 'target_directory'] },
  rename_group_file: { required: ['group_id', 'file_id', 'current_parent_directory', 'new_name'] },
  delete_group_file: { required: ['group_id', 'file_id'] },
  set_group_file_forever: { required: ['group_id', 'file_id'] },
  create_group_album: { required: ['group_id', 'name'], optional: ['desc'] },
  delete_group_album: { required: ['group_id', 'album_id'] },
  send_poke: { required: ['user_id'], optional: ['group_id'] },
  set_friend_category: { required: ['user_id', 'category_id'] },
  set_group_msg_mask: { required: ['group_id', 'mask'] },
  set_online_status: { required: ['status', 'ext_status', 'battery_status'] },
  set_qq_avatar: { required: ['file'] },
  set_qq_profile: { required: [], optional: ['nickname', 'personal_note'] },
} as const satisfies Record<string, { required: readonly (keyof typeof fieldTypes)[]; optional?: readonly (keyof typeof fieldTypes)[] }>;

type ManagementAction = keyof typeof managementActions;
export interface ManagementCommand {
  operation: string;
  account?: string;
  action: ManagementAction;
  params: Record<string, string | number | boolean>;
}

export interface RequestDecision {
  action: 'set_group_add_request' | 'set_friend_add_request';
  params: Record<string, string | boolean>;
}

export interface FileUpload {
  operation: string;
  account?: string;
  kind: 'private' | 'group';
  peer: string;
  path: string;
  name: string;
  folder?: string;
}

export interface ProviderUpload {
  action: 'upload_group_file' | 'upload_private_file';
  params: Record<string, string>;
}

export function validateFileUpload(value: Record<string, unknown>): FileUpload {
  const { operation, account, kind, peer, path, folder } = value;
  if (typeof path !== 'string' || path.length > 2000 || !isAbsolute(path) ||
      (kind !== 'group' && kind !== 'private') ||
      (folder !== undefined && (kind !== 'group' || typeof folder !== 'string' || folder.length > 1000))) {
    throw new Error('Invalid QQ file upload destination or path');
  }
  const name = value.name ?? basename(path);
  if (typeof name !== 'string' || !name || name.length > 240 || /[\/\\\x00-\x1f]/.test(name) || name === '.' || name === '..') {
    throw new Error('Invalid QQ file display name');
  }
  return { operation: checkOperation(operation), account: account === undefined ? undefined : checkId(account),
    kind, peer: checkId(peer), path, name, folder };
}

export const messageEffects = {
  read: 'mark_msg_as_read',
  react: 'set_msg_emoji_like',
  unreact: 'unset_msg_emoji_like',
  feature: 'set_essence_msg',
  unfeature: 'delete_essence_msg',
} as const;

export type MessageEffect = keyof typeof messageEffects;
export interface ProviderMessageEffect {
  action: typeof messageEffects[MessageEffect];
  params: Record<string, string | number>;
}

export function approvalFields(approve: unknown, reason: unknown) {
  if (typeof approve !== 'boolean' || (reason !== undefined && (typeof reason !== 'string' || reason.length > 500))) {
    throw new Error('Invalid QQ request decision');
  }
  return { approve, reason: reason as string | undefined };
}

export function validateManagement(value: unknown): ManagementCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected QQ management parameters');
  const { operation, account, action, params } = value as Record<string, unknown>;
  if (typeof action !== 'string' || !Object.hasOwn(managementActions, action)) throw new Error('Unknown QQ management action');
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('Expected QQ action fields');
  const input = params as Record<string, unknown>;
  const rule: { required: readonly (keyof typeof fieldTypes)[]; optional?: readonly (keyof typeof fieldTypes)[] } =
    managementActions[action as ManagementAction];
  const allowed = [...rule.required, ...rule.optional ?? []];
  if (Object.keys(input).some(key => !(allowed as string[]).includes(key)) ||
      rule.required.some(key => !(key in input)) || !Object.keys(input).length) throw new Error('Invalid fields for QQ management action');
  const fields: ManagementCommand['params'] = {};
  for (const name of allowed) {
    const v = input[name];
    if (v === undefined) continue;
    const type = fieldTypes[name];
    if (type === 'id') fields[name] = checkId(v);
    else if (type === 'boolean' && typeof v === 'boolean') fields[name] = v;
    else if (type === 'text' && typeof v === 'string' && v.length <= 2000) fields[name] = v;
    else if (type === 'number' && typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) fields[name] = v;
    else if ((type === 'seconds' || type === 'likes') && typeof v === 'number' && Number.isInteger(v) &&
      (type === 'seconds' ? v >= 0 && v <= 2592000 : v >= 1 && v <= 10)) fields[name] = v;
    else throw new Error('Invalid QQ management field ' + name);
  }
  return { operation: checkOperation(operation), account: account === undefined ? undefined : checkId(account),
    action: action as ManagementAction, params: fields };
}
