import { checkId } from './qq-outbound.js';
import type { QqTarget } from './onebot.js';

export const directoryReads = {
  qq_contacts: { action: 'get_friend_list', label: 'Page the QQ friend directory.', fields: [] },
  qq_contact_groups: { action: 'get_friends_with_category', label: 'Read QQ friend categories.', fields: [] },
  qq_groups: { action: 'get_group_list', label: 'Page the QQ group directory.', fields: [] },
  qq_group_info: { action: 'get_group_info', label: 'Read a QQ group profile.', fields: ['group'] },
  qq_group_members: { action: 'get_group_member_list', label: 'Page a QQ group member directory.', fields: ['group'] },
  qq_group_member: { action: 'get_group_member_info', label: 'Read a QQ group member profile.', fields: ['group', 'user'] },
  qq_profile: { action: 'get_stranger_info', label: 'Read a QQ user profile.', fields: ['user'] },
  qq_avatar: { action: 'get_qq_avatar', label: 'Read a QQ user avatar.', fields: ['user'] },
  qq_group_honor: { action: 'get_group_honor_info', label: 'Read QQ group honors.', fields: ['group'] },
  qq_group_file_storage: { action: 'get_group_file_system_info', label: 'Read QQ group file storage.', fields: ['group'] },
  qq_group_root_files: { action: 'get_group_root_files', label: 'Read the QQ group root files and folders.', fields: ['group'] },
  qq_group_folder_files: { action: 'get_group_files_by_folder', label: 'List QQ files in a group folder.', fields: ['group', 'folder_id'] },
  qq_group_albums: { action: 'get_group_album_list', label: 'List QQ group albums.', fields: ['group'] },
  qq_group_album_media: { action: 'get_group_album_media_list', label: 'List QQ group album items.', fields: ['group', 'album_id'], optional: ['attach_info'] },
  qq_group_notices: { action: '_get_group_notice', label: 'Read QQ group announcements.', fields: ['group'] },
  qq_group_notice_receipts: { action: '_get_group_notice_acklist', label: 'Read acknowledgments for a QQ announcement.', fields: ['group', 'notice_id'], optional: ['list_type'] },
  qq_group_essence: { action: 'get_essence_msg_list', label: 'Read QQ group featured messages.', fields: ['group'] },
  qq_group_mention_quota: { action: 'get_group_at_all_remain', label: 'Read the @all quota for a QQ group.', fields: ['group'] },
  qq_group_bans: { action: 'get_group_shut_list', label: 'Read QQ group mute status.', fields: ['group'] },
} as const;

export type DirectoryRead = keyof typeof directoryReads;
export interface QqRead {
  view?: import('./message-board.js').RecordView;
  tool: DirectoryRead | 'qq_remote_history';
  account?: string;
  group?: string;
  fields?: Record<string, string>;
  user?: string;
  kind?: QqTarget['kind'];
  peer?: string;
  cursor?: string;
  import?: boolean;
  offset: number;
  limit: number;
}

export function validateQqRead(value: unknown): QqRead {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected QQ read parameters');
  const { tool, account, group, user, kind, peer, cursor, import: importHistory, offset = 0, limit = 20 } = value as Record<string, unknown>;
  if (typeof tool !== 'string' || (tool !== 'qq_remote_history' && !Object.hasOwn(directoryReads, tool))) {
    throw new Error('Unknown QQ read operation');
  }
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
      typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid QQ read page');
  const checked = { account: account === undefined ? undefined : checkId(account), offset, limit };
  if (tool === 'qq_remote_history') {
    if (kind !== 'private' && kind !== 'group') throw new Error('Expected QQ history conversation type');
    if (importHistory !== undefined && typeof importHistory !== 'boolean') throw new Error('Invalid history import option');
    return { ...checked, tool, kind, import: importHistory, peer: checkId(peer), cursor: cursor === undefined ? undefined : checkId(cursor) };
  }
  const rule = directoryReads[tool as DirectoryRead];
  const rawFields = (value as { fields?: Record<string, unknown> }).fields ?? value as Record<string, unknown>;
  const fields: Record<string, string> = {};
  const optional: readonly string[] = 'optional' in rule ? rule.optional : [];
  for (const field of [...rule.fields, ...optional]) {
    if (field === 'group' || field === 'user') continue;
    const item = rawFields[field];
    if (item === undefined && optional.includes(field)) continue;
    if (typeof item !== 'string' || !item || item.length > 2048 || (field === 'list_type' && !['ack', 'unack'].includes(item))) {
      throw new Error('Invalid QQ read field ' + field);
    }
    fields[field] = item;
  }
  return { ...checked, tool: tool as DirectoryRead, fields,
    ...(rule.fields.some(field => field === 'group') ? { group: checkId(group) } : {}),
    ...(rule.fields.some(field => field === 'user') ? { user: checkId(user) } : {}) };
}
