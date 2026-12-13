"use strict";

// Repository methods for Mixing & Mastering orders (migration 6). One spec,
// two implementations: Supabase RPC (api/_lib/db.js) and direct PostgreSQL
// in tests (tests/helpers/pg-repository.js). Every SQL function returns one
// value (jsonb, uuid, boolean or text).

const ORDER_METHODS = {
  mixCreateOrder: ["mix_create_order", [["p_service_id", "text"], ["p_name", "text"], ["p_email", "text"], ["p_phone", "text"], ["p_track", "text"], ["p_ip_hash", "text"]]],
  mixAttachSession: ["mix_attach_session", [["p_order", "uuid"], ["p_session", "text"]]],
  mixFindBySession: ["mix_find_by_session", [["p_session", "text"]]],
  mixGetOrder: ["mix_get_order", [["p_order", "uuid"]]],
  mixMarkPaid: ["mix_mark_paid", [["p_order", "uuid"], ["p_session", "text"], ["p_payment_intent", "text"], ["p_amount", "int"], ["p_currency", "text"], ["p_link_days", "int"]]],
  mixRelease: ["mix_release", [["p_session", "text"], ["p_status", "text"]]],
  mixRecordRefund: ["mix_record_refund", [["p_payment_intent", "text"], ["p_fully", "boolean"]]],
  mixSetFolder: ["mix_set_folder", [["p_order", "uuid"], ["p_folder", "text"]]],
  mixStartFile: ["mix_start_file", [["p_order", "uuid"], ["p_slot", "text"], ["p_name", "text"], ["p_size", "bigint"], ["p_mime", "text"], ["p_md5", "text"], ["p_session_hash", "text"]]],
  mixFileBySession: ["mix_file_by_session", [["p_order", "uuid"], ["p_session_hash", "text"]]],
  mixCompleteFile: ["mix_complete_file", [["p_order", "uuid"], ["p_file", "uuid"], ["p_drive_file", "text"], ["p_drive_md5", "text"]]],
  mixRemoveFile: ["mix_remove_file", [["p_order", "uuid"], ["p_file", "uuid"]]],
  mixSaveNotes: ["mix_save_notes", [["p_order", "uuid"], ["p_notes", "text"]]],
  mixSubmitFiles: ["mix_submit_files", [["p_order", "uuid"]]],
  mixAdminList: ["mix_admin_list", [["p_limit", "int"]]],
  mixAdminEvents: ["mix_admin_events", [["p_order", "uuid"]]],
  mixAdminCheckFile: ["mix_admin_check_file", [["p_file", "uuid"], ["p_accept", "boolean"], ["p_note", "text"], ["p_actor", "text"]]],
  mixAdminSetStatus: ["mix_admin_set_status", [["p_order", "uuid"], ["p_status", "text"], ["p_delivery_url", "text"], ["p_actor", "text"]]],
  mixAdminLink: ["mix_admin_link", [["p_order", "uuid"], ["p_action", "text"], ["p_days", "int"], ["p_actor", "text"]]],
};

// Positional arguments of a method, in spec order.
function orderMethods(call) {
  const out = {};
  for (const [method, [fn, params]] of Object.entries(ORDER_METHODS)) {
    out[method] = (...args) => call(fn, params, params.map((_, i) => (args[i] === undefined ? null : args[i])));
  }
  return out;
}

module.exports = { ORDER_METHODS, orderMethods };
