"use strict";

// Repository methods for Mixing & Mastering orders (migrations 6, 7, 10),
// WhatsApp booking requests (migration 9) and project inquiries / clients
// (migration 14). One spec,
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
  // migration 7 (portal)
  mixLinkNonce: ["mix_link_nonce", [["p_order", "uuid"]]],
  mixRegisterToken: ["mix_register_token", [["p_order", "uuid"], ["p_version", "int"], ["p_hash", "text"]]],
  mixOrderByToken: ["mix_order_by_token", [["p_hash", "text"]]],
  mixLifecycle: ["mix_lifecycle", [["p_order", "uuid"]]],
  mixOrderExtras: ["mix_order_extras", [["p_order", "uuid"]]],
  mixSetDetails: ["mix_set_details", [["p_order", "uuid"], ["p_artist", "text"], ["p_track", "text"]]],
  mixSetFileRole: ["mix_set_file_role", [["p_order", "uuid"], ["p_file", "uuid"], ["p_slot", "text"], ["p_actor", "text"], ["p_staff", "boolean"]]],
  mixSaveFileAnalysis: ["mix_save_file_analysis", [["p_order", "uuid"], ["p_file", "uuid"], ["p_source", "text"], ["p_analyzer", "text"], ["p_metadata", "jsonb"], ["p_warnings", "text[]"]]],
  mixSetOriginalsFolder: ["mix_set_originals_folder", [["p_order", "uuid"], ["p_folder", "text"]]],
  mixSetSubfolder: ["mix_set_subfolder", [["p_order", "uuid"], ["p_key", "text"], ["p_folder", "text"]]],
  mixFindCopy: ["mix_find_copy", [["p_file", "uuid"], ["p_folder_key", "text"]]],
  mixNextCopyIndex: ["mix_next_copy_index", [["p_order", "uuid"], ["p_prefix", "text"]]],
  mixRegisterCopy: ["mix_register_copy", [["p_order", "uuid"], ["p_file", "uuid"], ["p_folder_key", "text"], ["p_dest_name", "text"], ["p_drive_file", "text"], ["p_actor", "text"]]],
  mixRenameCopy: ["mix_rename_copy", [["p_copy", "bigint"], ["p_name", "text"], ["p_actor", "text"]]],
  mixRelocateCopy: ["mix_relocate_copy", [["p_copy", "bigint"], ["p_folder_key", "text"], ["p_name", "text"], ["p_actor", "text"]]],
  mixEnqueueAnalysis: ["mix_enqueue_analysis", [["p_order", "uuid"], ["p_actor", "text"]]],
  mixClaimJob: ["mix_claim_job", [["p_worker", "text"], ["p_lease_seconds", "int"], ["p_job", "bigint"]]],
  mixFinishJob: ["mix_finish_job", [["p_job", "bigint"], ["p_worker", "text"], ["p_ok", "boolean"], ["p_result", "jsonb"], ["p_error", "text"]]],
  mixRecordClassification: ["mix_record_classification", [["p_file", "uuid"], ["p_job", "bigint"], ["p_category", "text"], ["p_family", "text"],
    ["p_confidence", "numeric"], ["p_margin", "numeric"], ["p_alternatives", "jsonb"], ["p_model", "text"], ["p_calibrated", "boolean"],
    ["p_decision", "text"], ["p_reasons", "text[]"]]],
  mixDecideClassification: ["mix_decide_classification", [["p_id", "bigint"], ["p_action", "text"], ["p_category", "text"], ["p_family", "text"], ["p_actor", "text"]]],
  mixAdminArchive: ["mix_admin_archive", [["p_order", "uuid"], ["p_actor", "text"]]],
  mixAdminList2: ["mix_admin_list2", [["p_limit", "int"], ["p_include_archived", "boolean"]]],
  // migration 9 (WhatsApp booking requests)
  requestCreate: ["request_create", [["p_client_ref", "text"], ["p_kind", "text"], ["p_service_id", "text"], ["p_service_label", "text"],
    ["p_start_date", "date"], ["p_start_time", "time"], ["p_duration", "int"], ["p_gross_cents", "int"], ["p_net_cents", "int"],
    ["p_vat_cents", "int"], ["p_vat_bps", "int"], ["p_ip_hash", "text"]]],
  requestAdminList: ["request_admin_list", [["p_status", "text"], ["p_kind", "text"], ["p_from", "date"], ["p_to", "date"], ["p_search", "text"], ["p_limit", "int"]]],
  requestGet: ["request_get", [["p_id", "uuid"]]],
  requestSetStatus: ["request_set_status", [["p_id", "uuid"], ["p_status", "text"], ["p_note", "text"], ["p_actor", "text"]]],
  requestConfirmBooking: ["request_confirm_booking", [["p_id", "uuid"], ["p_booking_kind", "text"], ["p_start_date", "date"], ["p_start_time", "time"],
    ["p_end_date", "date"], ["p_end_time", "time"], ["p_name", "text"], ["p_email", "text"], ["p_phone", "text"], ["p_price_cents", "int"],
    ["p_note", "text"], ["p_short_notice", "boolean"], ["p_actor", "text"]]],
  // migration 10 (Mix & Master orders confirmed by staff, no payment)
  mixConfirmRequest: ["mix_confirm_request", [["p_request", "uuid"], ["p_service_id", "text"], ["p_total_cents", "int"], ["p_name", "text"],
    ["p_email", "text"], ["p_phone", "text"], ["p_track", "text"], ["p_artist", "text"], ["p_link_days", "int"], ["p_actor", "text"]]],
  mixAdminCancelManual: ["mix_admin_cancel_manual", [["p_order", "uuid"], ["p_actor", "text"]]],
  // migration 14 (project inquiries, clients, notes)
  inquiryCreate: ["inquiry_create", [["p_submission", "uuid"], ["p_name", "text"], ["p_email", "text"], ["p_artist", "text"],
    ["p_instagram", "text"], ["p_service", "text"], ["p_description", "text"], ["p_tracks", "int"], ["p_deadline", "date"],
    ["p_links", "text[]"], ["p_budget", "text"], ["p_notes", "text"], ["p_consent", "boolean"], ["p_privacy_version", "text"],
    ["p_content_hash", "text"], ["p_ip_hash", "text"], ["p_page", "text"]]],
  inquiryEmailClaim: ["inquiry_email_claim", [["p_inquiry", "uuid"], ["p_kind", "text"], ["p_force", "boolean"]]],
  inquiryEmailComplete: ["inquiry_email_complete", [["p_inquiry", "uuid"], ["p_kind", "text"], ["p_outcome", "text"],
    ["p_provider_message_id", "text"], ["p_error", "text"]]],
  inquiryAdminList: ["inquiry_admin_list", [["p_status", "text"], ["p_search", "text"], ["p_limit", "int"]]],
  inquiryGet: ["inquiry_get", [["p_id", "uuid"]]],
  inquirySetStatus: ["inquiry_set_status", [["p_id", "uuid"], ["p_status", "text"], ["p_note", "text"], ["p_actor", "text"]]],
  clientAddNote: ["client_add_note", [["p_client", "uuid"], ["p_inquiry", "uuid"], ["p_body", "text"], ["p_actor", "text"]]],
  clientAdminList: ["client_admin_list", [["p_search", "text"], ["p_limit", "int"]]],
  clientGet: ["client_get", [["p_id", "uuid"]]],
  clientUpdate: ["client_update", [["p_id", "uuid"], ["p_name", "text"], ["p_artist", "text"], ["p_instagram", "text"], ["p_actor", "text"]]],
  clientErase: ["client_erase", [["p_id", "uuid"], ["p_actor", "text"]]],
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
