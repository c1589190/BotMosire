import { managementActions, messageEffects } from './qq-management.js';
import { directoryReads } from './qq-directory.js';

// Canonical actions from the LLOneBot v8.3.2 registry (dc2b2b90092ef0f571b5546878288b83fff1e436).
const groups = {
  'source': [
    'get_version_info', 'get_status', 'get_login_info', 'can_send_image', 'can_send_record',
    'get_event',
  ],
  'outbound': [
    'send_msg', 'send_private_msg', 'send_group_msg', 'send_forward_msg', 'send_group_forward_msg',
    'send_private_forward_msg', 'forward_friend_single_msg', 'forward_group_single_msg', 'delete_msg', 'mark_msg_as_read',
    'fetch_emoji_like', 'set_msg_emoji_like', 'unset_msg_emoji_like', 'send_group_ai_record', 'send_poke',
    'group_poke', 'friend_poke', 'get_ai_characters', 'fetch_custom_face', 'get_recommend_face',
  ],
  'directory': [
    'get_friend_list', 'get_friends_with_category', 'get_group_list', 'get_group_info', 'get_group_member_info',
    'get_group_member_list', 'get_group_honor_info', 'get_stranger_info', 'get_qq_avatar', 'get_msg',
    'get_forward_msg', 'get_group_msg_history', 'get_friend_msg_history', 'get_profile_like_count', 'get_profile_like',
    'get_profile_like_me',
  ],
  'media': [
    'get_image', 'get_record', 'get_file', 'download_file', 'get_private_file_url',
    'ocr_image', 'voice_msg_to_text', 'upload_group_file', 'upload_private_file', 'get_group_root_files',
    'get_group_files_by_folder', 'get_group_file_url', 'get_group_file_system_info', 'create_group_file_folder', 'delete_group_folder',
    'rename_group_file_folder', 'delete_group_file', 'move_group_file', 'rename_group_file', 'set_group_file_forever',
    'get_group_album_list', 'get_group_album_media_list', 'create_group_album', 'upload_group_album', 'delete_group_album',
    'get_flash_file_info', 'get_flash_file_download_urls', 'download_flash_file', 'upload_flash_file', 'reshare_flash_file',
  ],
  'account': [
    'get_group_system_msg', 'set_group_add_request', 'set_friend_add_request', 'get_doubt_friends_add_request', 'set_doubt_friends_add_request',
    'send_like', 'delete_friend', 'set_friend_remark', 'set_friend_category', 'set_online_status',
    'set_qq_profile', 'set_qq_avatar', 'set_input_status',
  ],
  'group': [
    'set_group_kick', 'batch_delete_group_member', 'set_group_ban', 'set_group_whole_ban', 'get_group_shut_list',
    'set_group_admin', 'set_group_card', 'set_group_name', 'set_group_leave', 'set_group_special_title',
    'set_group_portrait', 'set_group_msg_mask', 'set_group_remark', 'get_group_at_all_remain', 'get_essence_msg_list',
    'set_essence_msg', 'delete_essence_msg', '_send_group_notice', '_get_group_notice', '_delete_group_notice',
    '_get_group_notice_acklist', 'send_group_sign', 'get_group_signed_list',
  ],
  'provider': [
    'get_config', 'set_config', 'set_restart', 'get_robot_uin_range',
  ],
  'internal': [
    'get_cookies', 'get_credentials', 'get_csrf_token', 'get_rkey', '.handle_quick_operation',
    'llonebot_debug', 'send_pb',
  ],
  'upstream-unavailable': [
    'scan_qrcode', 'clean_cache', 'get_guild_list', 'get_group_ignore_add_request',
  ],
} as const;

const tools: Record<string, string> = {
  get_version_info: 'qq_capabilities', get_status: 'qq_capabilities',
  upload_group_file: 'qq_upload_file', upload_private_file: 'qq_upload_file',
  set_friend_add_request: 'qq_request_decide', set_group_add_request: 'qq_request_decide',
  get_login_info: 'qq_source_status', can_send_image: 'qq_capabilities', can_send_record: 'qq_capabilities',
  send_group_msg: 'qq_send', send_private_msg: 'qq_send', send_msg: 'qq_send',
  send_forward_msg: 'qq_forward', send_group_forward_msg: 'qq_forward', send_private_forward_msg: 'qq_forward',
  forward_friend_single_msg: 'qq_forward', forward_group_single_msg: 'qq_forward', delete_msg: 'qq_recall',
  ...Object.fromEntries(Object.values(messageEffects).map(action => [action, 'qq_message_action'])),
  ...Object.fromEntries(Object.keys(managementActions).map(action => [action, 'qq_manage'])),
  ...Object.fromEntries(Object.entries(directoryReads).map(([name, { action }]) => [action, name])),
  get_group_msg_history: 'qq_remote_history', get_friend_msg_history: 'qq_remote_history', get_forward_msg: 'qq_forward_view',
  get_file: 'qq_file_view', get_group_file_url: 'qq_file_view', voice_msg_to_text: 'qq_provider_transcribe',
  get_image: 'qq_media_view', get_record: 'qq_voice_view',
};

export const llonebot832 = Object.entries(groups).flatMap(([module, actions]) => actions.map(action => ({
  action, module, tool: tools[action] ?? null,
  disposition: module === 'internal' ? 'INTERNAL' : module === 'upstream-unavailable' ? 'UPSTREAM_UNAVAILABLE' : 'REGISTERED',
})));
