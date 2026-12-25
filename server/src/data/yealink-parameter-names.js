/**
 * Every parameter name in Yealink's own guide, and nothing else about them.
 *
 * From the "Yealink SIP-T2 Series/T4 Series/T5 Series/CP920 IP Phones
 * Administrator's Guide" for firmware 84, read out of the published document
 * by its parameter tables:
 *   https://www.ultatel.com/wp-content/uploads/2021/08/exp43.pdf
 *
 * A Yealink ignores a name it does not know without a word, so the only way to
 * learn that a line does nothing is to look its name up. X, Y and Z stand for a
 * number (an account, a server, a key) and C for a codec's name.
 *
 * A name missing from here is not therefore wrong: the guide covers those
 * models on that firmware, and a T58W or an older phone knows names it does
 * not. The checks say "not known" for one of those, and only call a name
 * misspelt when it is one or two letters from one that is here.
 */
export const YEALINK_PARAMETER_NAMES = `
account.X.100rel_enable account.X.acd.available account.X.acd.available_url account.X.acd.away_url
account.X.acd.call_information account.X.acd.enable account.X.acd.initial_state account.X.acd.refresh_url
account.X.acd.unavailable_reason_enable account.X.alert_info account.X.alert_info_url_enable
account.X.always_fwd.enable account.X.always_fwd.off_code account.X.always_fwd.on_code
account.X.always_fwd.target account.X.anonymous_call account.X.anonymous_call.server_base_only
account.X.anonymous_call_offcode account.X.anonymous_call_oncode account.X.anonymous_reject_offcode
account.X.anonymous_reject_oncode account.X.auth_name account.X.auto_answer account.X.auto_answer_mute_enable
account.X.auto_dial_enable account.X.auto_dial_num account.X.auto_label.enable account.X.auto_label.rule
account.X.bla.notify_with_expire.enable account.X.bla.subscribe_uri_build_type account.X.bla_number
account.X.bla_subscribe_period account.X.blf.blf_list_uri account.X.blf.match_host.enable
account.X.blf.subscribe_event account.X.blf.subscribe_period account.X.blf_list_barge_in_code
account.X.blf_list_call_parked_code account.X.blf_list_call_parked_list account.X.blf_list_code
account.X.blf_list_retrieve_call_parked_code account.X.busy_fwd.enable account.X.busy_fwd.off_code
account.X.busy_fwd.on_code account.X.busy_fwd.target account.X.bw_disp_code.Y account.X.bw_disp_code_name.Y
account.X.call_center.call_info_enable account.X.call_center.disp_code_enable
account.X.call_center.emergency_enable account.X.call_center.queue_status_enable
account.X.call_center.queue_status_light_enable account.X.call_center.show_call_info_time
account.X.call_center.trace_enable account.X.call_id_mode account.X.call_info account.X.call_recording.enable
account.X.callpark_enable account.X.check_cseq.enable account.X.check_to_tag.enable account.X.cid_source
account.X.cid_source_ppi account.X.cid_source_privacy account.X.codec.C.enable account.X.codec.C.priority
account.X.codec.opus.para account.X.compact_header_enable account.X.conf_type account.X.conf_uri
account.X.contact_take_line_param account.X.cp_source account.X.custom_ua account.X.dial_tone
account.X.dialoginfo_callpickup account.X.dialplan.digitmap.apply_to.forward
account.X.dialplan.digitmap.apply_to.history_dial account.X.dialplan.digitmap.apply_to.press_send
account.X.dialplan.digitmap.enable account.X.dialplan.digitmap.interdigit_long_timer
account.X.dialplan.digitmap.interdigit_short_timer account.X.dialplan.digitmap.no_match_action
account.X.dialplan.digitmap.string account.X.direct_pickup_code account.X.display_mwi.enable
account.X.display_name account.X.dnd.enable account.X.dnd.feature_key_sync.enable account.X.dnd.off_code
account.X.dnd.on_code account.X.dns_cache_type account.X.dtmf.dtmf_payload account.X.dtmf.info_type
account.X.dtmf.type account.X.enable account.X.enable_user_equal_phone account.X.fallback.redundancy_type
account.X.fallback.timeout account.X.feature_key_sync.enable account.X.features.call_decline.enable
account.X.flexible_seating.enable account.X.forward.feature_key_sync.enable account.X.group_pickup_code
account.X.gruu.enable account.X.hold_use_inactive account.X.hoteling.auto_login_enable
account.X.hoteling.enable account.X.hoteling.expires account.X.hoteling.mode account.X.hoteling.password
account.X.hoteling.pin account.X.hoteling.user_id account.X.insert_outbound_in_route.enable
account.X.invite_with_pani_header.enable account.X.invite_with_rpid_header.enable account.X.label
account.X.line_seize.expires account.X.missed_calllog account.X.music_on_hold_type account.X.music_server_uri
account.X.mwi_parse_terminated account.X.naptr_build account.X.nat.nat_traversal account.X.nat.rport
account.X.nat.udp_update_enable account.X.nat.udp_update_time account.X.number_of_linekey
account.X.out_dialog_blf_enable account.X.outbound_proxy.Y.address account.X.outbound_proxy.Y.failback_mode
account.X.outbound_proxy.Y.failback_timeout account.X.outbound_proxy.Y.port
account.X.outbound_proxy.Y.retry_counts account.X.outbound_proxy_enable
account.X.outbound_proxy_fallback_interval account.X.password account.X.path.enable
account.X.picture_info_enable account.X.ptime account.X.reason_code.Y account.X.reason_code_name.Y
account.X.redundancy_with_reg_fail.enable account.X.refresh_remote_id.enable account.X.reg_fail_retry_interval
account.X.reg_failed_retry_max_time account.X.reg_failed_retry_min_time account.X.register_expires_overlap
account.X.register_line account.X.register_mac account.X.reject_anonymous_call account.X.ringtone.ring_type
account.X.sca_manage_interface_display_time account.X.security_classification.enable
account.X.send_anonymous_code account.X.send_anonymous_rejection_code account.X.session_timer.enable
account.X.session_timer.expires account.X.session_timer.refresher account.X.share_line.barge_in.enable
account.X.shared_line account.X.shared_line_callpull_code account.X.shared_line_one_touch_bargein.enable
account.X.shared_line_one_touch_retrieve.enable account.X.sip_server.Y.address account.X.sip_server.Y.expires
account.X.sip_server.Y.failback_mode account.X.sip_server.Y.failback_timeout
account.X.sip_server.Y.invite_retry_counts account.X.sip_server.Y.outbound_proxy_enable
account.X.sip_server.Y.port account.X.sip_server.Y.register_on_enable account.X.sip_server.Y.retry_counts
account.X.sip_server.Y.transport_type account.X.sip_server_mode account.X.sip_server_type
account.X.srtp.unencrypted_rtcp.enable account.X.srtp.unencrypted_rtp.enable account.X.srtp_encryption
account.X.srtp_lifetime account.X.static_cache_pri account.X.sub_fail_retry_interval
account.X.subscribe_acd_expires account.X.subscribe_expires_overlap account.X.subscribe_mwi
account.X.subscribe_mwi_expires account.X.subscribe_mwi_to_vm account.X.subscribe_register
account.X.supervisor_info_code.Y account.X.supervisor_info_code_name.Y
account.X.third_part_request_with_route.enable account.X.timeout_fwd.enable account.X.timeout_fwd.off_code
account.X.timeout_fwd.on_code account.X.timeout_fwd.target account.X.timeout_fwd.timeout
account.X.unregister_on_reboot account.X.update_ack_while_dialing account.X.user_name
account.X.vq_rtcpxr.collector_name account.X.vq_rtcpxr.collector_server_host
account.X.vq_rtcpxr.collector_server_port account.X.xsi.host account.X.xsi.password account.X.xsi.port
account.X.xsi.server_type account.X.xsi.user acd.auto_available_timer acd.available_fixed_display.enable
acd.disp_code_fixed_display.enable acd.enable acd.logout_fixed_display.enable acd.trace_fixed_display.enable
action_url.always_fwd_off action_url.always_fwd_on action_url.answer_new_incoming_call
action_url.attended_transfer_call action_url.blind_transfer_call action_url.busy_fwd_off
action_url.busy_fwd_on action_url.busy_to_idle action_url.call_established action_url.call_remote_canceled
action_url.call_terminated action_url.call_waiting_off action_url.call_waiting_on action_url.cancel_callout
action_url.dnd_off action_url.dnd_on action_url.forward_incoming_call action_url.handfree action_url.headset
action_url.held action_url.hold action_url.idle_to_busy action_url.incoming_call action_url.ip_change
action_url.missed_call action_url.mute action_url.no_answer_fwd_off action_url.no_answer_fwd_on
action_url.off_hook action_url.on_hook action_url.outgoing_call action_url.peripheral_information
action_url.register_failed action_url.registered action_url.reject_incoming_call action_url.remote_busy
action_url.setup_autop_finish action_url.setup_completed action_url.transfer_call action_url.transfer_failed
action_url.transfer_finished action_url.unheld action_url.unhold action_url.unmute action_url.unregistered
action_url.vpn_ip auto_dst.url auto_redial.enable auto_redial.interval auto_redial.times
base.double_pin_code.enable base.pin_code base.pin_code_for_register blf.enhanced.callin.callin.action
blf.enhanced.callin.enable blf.enhanced.callin.idle.action blf.enhanced.callin.led
blf.enhanced.callin.talking.action blf.enhanced.callout.callin.action blf.enhanced.callout.enable
blf.enhanced.callout.idle.action blf.enhanced.callout.led blf.enhanced.callout.talking.action
blf.enhanced.dnd.enable blf.enhanced.dnd.led blf.enhanced.hold.enable blf.enhanced.hold.led
blf.enhanced.idle.callin.action blf.enhanced.idle.enable blf.enhanced.idle.idle.action blf.enhanced.idle.led
blf.enhanced.idle.talking.action blf.enhanced.parked.callin.action blf.enhanced.parked.enable
blf.enhanced.parked.idle.action blf.enhanced.parked.led blf.enhanced.parked.talking.action
blf.enhanced.talking.callin.action blf.enhanced.talking.enable blf.enhanced.talking.idle.action
blf.enhanced.talking.led blf.enhanced.talking.talking.action blf.listen_barge_in_code blf.normal_barge_in_code
blf.whisper_barge_in_code bluetooth.a2dp_sink bluetooth.connect_confirm.enable bw.call_recording.mode
bw.calllog_and_dir bw.emergency_calling.enable bw.enable bw.flexible_seating.remember_password.ldap.enable
bw.virtual_user.1.enable bw.virtual_user.1.label bw.virtual_user.1.xsi.dnd.enable bw.virtual_user.1.xsi.host
bw.virtual_user.1.xsi.password bw.virtual_user.1.xsi.port bw.virtual_user.1.xsi.server_type
bw.virtual_user.1.xsi.user bw.voice_mail.visual.display_videomail.enable bw.voice_mail.visual.enable
bw.xmpp.change_presence.enable bw.xmpp.change_presence.force_manual.enable bw.xmpp.enable
bw.xmpp.presence_icon.mode bw.xsi.call_log.delete.enable bw.xsi.call_log.enable
bw.xsi.call_log.multiple_accounts.enable bw.xsi.directory.alphabetized_by_lastname.enable
bw.xsi.directory.enable bw.xsi.directory.update.enable bw.xsi.enable bw_phonebook.custom
bw_phonebook.enterprise_common_displayname bw_phonebook.enterprise_common_enable
bw_phonebook.enterprise_displayname bw_phonebook.enterprise_enable bw_phonebook.group_common_displayname
bw_phonebook.group_common_enable bw_phonebook.group_displayname bw_phonebook.group_enable
bw_phonebook.personal_displayname bw_phonebook.personal_enable call_waiting.enable call_waiting.mode
call_waiting.off_code call_waiting.on_code call_waiting.tone custom.features.dsskey_lock_type
custom.features.dsskey_unlock_password custom.handset.auto_answer.enable custom.handset.auto_intercom
custom.handset.backlight_in_charger.enable custom.handset.backlight_out_of_charger.enable
custom.handset.color_scheme custom.handset.confirmation_tone.enable custom.handset.date_format
custom.handset.eco_mode.enable custom.handset.keypad_light.enable custom.handset.keypad_tone.enable
custom.handset.language custom.handset.low_battery_tone.enable custom.handset.missed_call_notify_light.enable
custom.handset.screen_saver.enable custom.handset.time_format custom.handset.voice_mail_notify_light.enable
custom.handset.wallpaper custom_softkey_call_failed.url custom_softkey_call_in.url
custom_softkey_connecting.url custom_softkey_dialing.url custom_softkey_ring_back.url
custom_softkey_talking.url default_input_method.dialing default_input_method.xml_browser_input_screen
default_input_method.xsi_password dialplan.area_code.code dialplan.area_code.line_id
dialplan.area_code.max_len dialplan.area_code.min_len dialplan.block_out.line_id.X dialplan.block_out.number.X
dialplan.dialnow.line_id.X dialplan.dialnow.rule.X dialplan.digitmap.active.on_hook_dialing
dialplan.digitmap.apply_to.directory_dial dialplan.digitmap.apply_to.forward
dialplan.digitmap.apply_to.history_dial dialplan.digitmap.apply_to.on_hook_dial
dialplan.digitmap.apply_to.prefix_key dialplan.digitmap.apply_to.press_send dialplan.digitmap.enable
dialplan.digitmap.interdigit_long_timer dialplan.digitmap.interdigit_short_timer
dialplan.digitmap.no_match_action dialplan.digitmap.string dialplan.emergency.X.server_priority
dialplan.emergency.X.value dialplan.emergency.asserted_id.sip_account dialplan.emergency.asserted_id_source
dialplan.emergency.custom_asserted_id dialplan.emergency.enable dialplan.emergency.held.request_element.X.name
dialplan.emergency.held.request_element.X.value dialplan.emergency.held.request_type
dialplan.emergency.held.secondary.server_url dialplan.emergency.held.server_url
dialplan.emergency.server.X.address dialplan.emergency.server.X.port
dialplan.emergency.server.X.transport_type dialplan.replace.line_id.X dialplan.replace.prefix.X
dialplan.replace.replace.X dialplan.transfer.mode dialplan_dialnow.url dialplan_replace_rule.url
directory.edit_default_input_method directory.search_default_input_method directory.search_type
directory.update_time_interval directory_setting.bw_directory.enable directory_setting.bw_directory.priority
directory_setting.bw_uc_buddies.enable directory_setting.bw_uc_buddies.priority
directory_setting.history.enable directory_setting.history.priority directory_setting.ldap.enable
directory_setting.ldap.priority directory_setting.local_directory.enable
directory_setting.local_directory.priority directory_setting.remote_phone_book.enable
directory_setting.remote_phone_book.priority distinctive_ring_tones.alert_info.X.ringer
distinctive_ring_tones.alert_info.X.text dns_cache_a.X.ip dns_cache_a.X.name dns_cache_a.X.ttl
dns_cache_naptr.X.name dns_cache_naptr.X.order dns_cache_naptr.X.preference dns_cache_naptr.X.replace
dns_cache_naptr.X.service dns_cache_naptr.X.ttl dns_cache_srv.X.name dns_cache_srv.X.port
dns_cache_srv.X.priority dns_cache_srv.X.target dns_cache_srv.X.ttl dns_cache_srv.X.weight
edk.edklist.X.action edk.edklist.X.enable edk.edklist.X.mname edk.edkprompt.X.enable edk.edkprompt.X.label
edk.edkprompt.X.title edk.edkprompt.X.type edk.edkprompt.X.userfeedback edk.id_mode.enable
expansion_module.X.key.Y.extension expansion_module.X.key.Y.label expansion_module.X.key.Y.line
expansion_module.X.key.Y.type expansion_module.X.key.Y.value expansion_module.X.key.Y.xml_phonebook
expansion_module.backgrounds expansion_module.page_tip.blf_call_in.enable
expansion_module.page_tip.blf_call_in.led expkey.type_range.custom features.acoustic_shield.level
features.acoustic_shield.mode features.action_uri.enable features.action_uri_force_autop
features.action_uri_limit_ip features.alert_info_tone features.allow_mute features.anonymous_response_code
features.auto_answer.first_call_only features.auto_answer.ring_type features.auto_answer_delay
features.auto_answer_tone.enable features.auto_linekeys.enable features.auto_recording.enable
features.auto_release_bla_line features.barge_in_via_username.enable features.blf.intercom_mode.enable
features.blf.ring_type features.blf.show_callinfo.enable features.blf_active_backlight.enable
features.blf_extension.mode features.blf_led_mode features.blf_list_version features.blf_pickup_only_send_code
features.block_linekey_in_menu.enable features.bluetooth_adapter_name features.bluetooth_enable
features.busy_tone_delay features.call.dialtone_time_out features.call_completion_enable
features.call_decline.enable features.call_invite_format features.call_log_merge.enable
features.call_log_show_num features.call_num_filter features.call_out_directory_by_off_hook.enable
features.call_out_history_by_off_hook.enable features.call_park.direct_send.enable features.call_park.enable
features.call_park.group_enable features.call_park.group_park_code features.call_park.line_restriction.enable
features.call_park.park_code features.call_park.park_mode features.call_park.park_retrieve_code
features.call_park.park_ring features.call_park.park_visual_notify_enable
features.call_park.performby_holdhardkey.enable features.caller_name_type_on_dialing
features.calllog_detailed_information features.conference.local.enable
features.conference.with_previous_call.enable features.config_dsskey_length features.congestion_tone.codelist
features.csta_control.enable features.custom_auto_answer_tone.enable features.custom_softkey_dynamic.enable
features.custom_version_info features.direct_ip_call_enable features.dnd.allow
features.dnd.emergency_authorized_number features.dnd.emergency_enable features.dnd.enable
features.dnd.feature_key_sync.enable features.dnd.feature_key_sync.local_processing.enable
features.dnd.large_icon.enable features.dnd.off_code features.dnd.on_code features.dnd_mode
features.dnd_refuse_code features.dtmf.duration features.dtmf.hide features.dtmf.hide_delay
features.dtmf.min_interval features.dtmf.repetition features.dtmf.replace_tran features.dtmf.transfer
features.dtmf.volume features.enhanced_dss_keys.enable features.factory_pwd_enable
features.feature_key_sync.enable features.flash_url_dsskey_led.enable
features.forward.emergency.authorized_number features.forward.emergency.enable
features.forward.feature_key_sync.enable features.forward.no_answer.show_ring_times
features.forward_call_popup.enable features.fwd.allow features.fwd_diversion_enable features.fwd_mode
features.group_listen_in_talking_enable features.handset_mode.enable features.headset.ctrl_call.enable
features.headset_mode.enable features.headset_prior features.headset_training
features.hide_feature_access_codes.enable features.homescreen_softkey.acd.enable
features.homescreen_softkey.hoteling.enable features.hotline_delay features.hotline_number
features.idle_recording.enable features.ignore_incoming_call.enable features.intercom.allow
features.intercom.barge features.intercom.barge_in_dialing.enable features.intercom.feature_access_code
features.intercom.headset_prior.enable features.intercom.led.enable features.intercom.mode
features.intercom.mute features.intercom.subscribe.enable features.intercom.tone
features.ip_call.auto_answer.enable features.keep_dnd.enable features.keep_mute.enable
features.keep_switch_page_key.enable features.key_as_send features.key_tone
features.linekey_call_with_default_account features.local_calllog.received.replace_rule
features.local_conf.combine_with_one_press.enable features.missed_call_popup.enable features.ms.X.mode
features.ms.X.slave_handset_number features.mute.autoanswer_mute.enable features.no_answer_code
features.normal_refuse_code features.off_hook_answer.enable features.ok_key.talking.mode
features.parked_call_monitor.blf.ring_type features.parked_call_monitor.blf_audio_enable
features.parked_call_monitor.blf_visual_enable features.partition_tone features.password_dial.enable
features.password_dial.length features.password_dial.prefix features.pickup.blf_audio.list
features.pickup.blf_audio_enable features.pickup.blf_visual.list features.pickup.blf_visual_enable
features.pickup.direct_pickup_code features.pickup.direct_pickup_enable features.pickup.group_pickup_code
features.pickup.group_pickup_enable features.pickup_display.method features.play_held_tone.delay
features.play_held_tone.enable features.play_held_tone.interval features.play_hold_tone.delay
features.play_hold_tone.enable features.play_hold_tone.interval features.play_local_dtmf_tone_enable
features.play_mute_tone.enable features.play_mute_tone.interval features.power_saving.enable
features.power_saving.intelligent_mode features.power_saving.off_hour.idle_timeout
features.power_saving.office_hour.idle_timeout features.power_saving.office_hour.thursday
features.power_saving.power_led_flash.off_time features.power_saving.power_led_flash.on_time
features.power_saving.user_input_ext.idle_timeout features.reboot_in_talk_enable features.redial_tone
features.redial_via_local_sip_server.enable features.relog_offtime features.remote_phonebook.enable
features.remote_phonebook.enter_update_enable features.remote_phonebook.flash_time
features.reset_by_long_press_enable features.ringer_device.is_use_headset features.rtp_symmetric.enable
features.save_call_history features.save_init_num_to_history.enable features.send_key_tone
features.send_pound_key features.shorten_linekey_label.enable features.show_action_uri_option
features.show_default_account features.speaker_mode.enable features.station_name.scrolling_display
features.station_name.value features.text_message.enable features.text_message_popup.enable
features.touch_tone features.transfer_keep_session2_after_failed.enable features.uc_dir.match_tail_number
features.uc_password features.uc_username features.upload_server features.usb_call_recording.enable
features.voice_mail_alert.enable features.voice_mail_popup.enable features.voice_mail_tone_enable
features.xml_browser.loading_tip.delay features.xml_browser.pwd features.xml_browser.user_name
force.voice.ring_vol forward.always.enable forward.always.off_code forward.always.on_code
forward.always.target forward.busy.enable forward.busy.off_code forward.busy.on_code forward.busy.target
forward.idle_access_always_fwd.enable forward.international.enable forward.no_answer.enable
forward.no_answer.off_code forward.no_answer.on_code forward.no_answer.target forward.no_answer.timeout
google_contact_server.display_mode google_contact_server.enable gui_input_method.delete gui_input_method.url
gui_lang.delete gui_lang.url gui_onscreen_keyboard.url handset.X.contact_list.url
handset.X.dial_out_default_line handset.X.dial_out_lines handset.X.hac.enable handset.X.incoming_lines
handset.X.name hotdesking.dsskey_outbound_enable hotdesking.dsskey_password_enable
hotdesking.dsskey_register_name_enable hotdesking.dsskey_sip_server_enable hotdesking.dsskey_username_enable
hotdesking.startup_outbound_enable hotdesking.startup_password_enable hotdesking.startup_register_name_enable
hotdesking.startup_sip_server_enable hotdesking.startup_username_enable hoteling.authentication_mode lang.gui
lang.wui lcd_logo.delete lcd_logo.url lcl.datetime.date.format ldap.anonymous_bind_operation.enable ldap.base
ldap.call_in_lookup ldap.call_out_lookup ldap.custom_extra_attr_name ldap.customize_label
ldap.display_extra_attr ldap.display_name ldap.enable ldap.extra_attr ldap.host
ldap.incoming_call_special_search.enable ldap.ldap_sort ldap.max_hits ldap.name_attr ldap.name_filter
ldap.numb_attr ldap.numb_display_mode ldap.number_filter ldap.password ldap.port ldap.search_type
ldap.tls_mode ldap.user ldap.version linekey.X.extension linekey.X.label linekey.X.line linekey.X.type
linekey.X.value linekey.X.xml_phonebook linekey.type_range.custom local.dsskey_type_config.mode
local_contact.data.delete local_contact.data.url local_contact.data_photo_tar.url
local_contact.favorite.enable local_contact.icon.url local_contact.icon_image.url local_contact.image.url
local_contact.photo.url local_time.date_format local_time.dhcp_time local_time.dst_time_type
local_time.end_time local_time.interval local_time.manual_ntp_srv_prior local_time.manual_time_enable
local_time.ntp_server1 local_time.ntp_server2 local_time.offset_time local_time.start_time
local_time.summer_time local_time.time_format local_time.time_zone local_time.time_zone_name multicast.codec
multicast.listen_address.X.channel multicast.listen_address.X.ip_address multicast.listen_address.X.label
multicast.listen_address.X.volume multicast.paging_address.X.channel multicast.paging_address.X.ip_address
multicast.paging_address.X.label multicast.receive.enhance_volume multicast.receive.ignore_dnd.priority
multicast.receive.use_speaker multicast.receive_priority.enable multicast.receive_priority.priority
over_the_air.base_trigger over_the_air.handset_tip over_the_air.handset_trigger over_the_air.url
over_the_air.url.w52h over_the_air.url.w53h over_the_air.url.w56h phone_setting.active_backlight_level
phone_setting.auto_blf_list_enable phone_setting.backgrounds phone_setting.backgrounds_with_dsskey_unfold
phone_setting.backlight_time phone_setting.blf_list_sequence_type
phone_setting.call_appearance.calls_per_linekey phone_setting.call_display_name.mode
phone_setting.call_info_display_method phone_setting.called_party_info_display.enable
phone_setting.change_183_to_180 phone_setting.common_power_led_enable
phone_setting.contact_photo_display.enable phone_setting.contrast phone_setting.custom_softkey.apply_to_states
phone_setting.custom_softkey_enable phone_setting.dialnow_delay phone_setting.dsskey_directory_auto.enable
phone_setting.dsskey_label.display_method phone_setting.early_media.rtp_sniffer.timeout
phone_setting.emergency.number phone_setting.end_call_net_disconnect.enable
phone_setting.end_call_on_hook.enable phone_setting.favorite_sequence_type phone_setting.headsetkey_mode
phone_setting.hold_or_swap.mode phone_setting.icon.delete phone_setting.icon.url
phone_setting.idle_clock_display.enable phone_setting.idle_dsskey_and_title.transparency
phone_setting.inactive_backlight_level phone_setting.incoming_call.horizontal_roll_interval
phone_setting.incoming_call.reject.enable phone_setting.incoming_call_when_dialing.priority
phone_setting.inter_digit_time phone_setting.is_deal180 phone_setting.keytype_sequence
phone_setting.lcd_logo.mode phone_setting.little_contact_photo_display.enable phone_setting.logon_wizard
phone_setting.logon_wizard_forever_wait phone_setting.mail_power_led_flash_enable
phone_setting.missed_call_power_led_flash.enable phone_setting.mute_power_led_flash_enable
phone_setting.page_tip phone_setting.phone_lock.enable phone_setting.phone_lock.lock_key_type
phone_setting.phone_lock.lock_time_out phone_setting.phone_lock.unlock_pin phone_setting.predial_autodial
phone_setting.reserve_certs_config.enable phone_setting.reverse_lookup.contact_list.replace.pattern
phone_setting.reverse_lookup.contact_list.replace.with
phone_setting.reverse_lookup.incoming_call.replace.pattern
phone_setting.reverse_lookup.incoming_call.replace.with phone_setting.ring_duration
phone_setting.ring_for_tranfailed phone_setting.ring_power_led_flash_enable phone_setting.ring_type
phone_setting.ringback_timeout phone_setting.ringing_timeout phone_setting.search.highlight_keywords.enable
phone_setting.search_t9.enable phone_setting.show_code403 phone_setting.talk_and_dial_power_led_enable
phone_setting.uc_favorite_sequence_type phone_setting.virtual_keyboard.enable
phone_setting.vq_rtcpxr.interval_report.enable phone_setting.vq_rtcpxr.session_report.enable
phone_setting.vq_rtcpxr.states_show_on_gui.enable phone_setting.vq_rtcpxr_delay_threshold_critical
phone_setting.vq_rtcpxr_delay_threshold_warning phone_setting.vq_rtcpxr_display_jitter.enable
phone_setting.vq_rtcpxr_display_local_call_id.enable phone_setting.vq_rtcpxr_display_local_codec.enable
phone_setting.vq_rtcpxr_display_moscq.enable phone_setting.vq_rtcpxr_display_moslq.enable
phone_setting.vq_rtcpxr_display_start_time.enable phone_setting.vq_rtcpxr_display_stop_time.enable
phone_setting.vq_rtcpxr_interval_period phone_setting.vq_rtcpxr_moslq_threshold_critical
phone_setting.vq_rtcpxr_moslq_threshold_warning phone_setting.warnings_display.mode programablekey.X.extension
programablekey.X.history_type programablekey.X.line programablekey.X.type programablekey.X.value
programablekey.X.xml_phonebook programablekey.type_range.custom pstn.account.X.auto_answer
pstn.account.X.auto_answer_mute_enable pstn.account.X.enable pstn.account.X.label
pstn.account.X.missed_calllog pstn.account.X.ring_type push_xml.block_in_calling push_xml.password
push_xml.phonebook.search.delay push_xml.server push_xml.sip_notify push_xml.username
remote_phonebook.data.X.name remote_phonebook.data.X.password remote_phonebook.data.X.url
remote_phonebook.data.X.username remote_phonebook.display_name ringtone.delete ringtone.url
screensaver.clock_move_interval screensaver.delete screensaver.display_clock.enable
screensaver.picture_change_interval screensaver.type screensaver.upload_url screensaver.wait_time
screensaver.xml_browser.url search_in_dialing.bw_directory.enable search_in_dialing.bw_directory.priority
search_in_dialing.bw_uc_buddies.enable search_in_dialing.bw_uc_buddies.priority
search_in_dialing.history.enable search_in_dialing.history.priority search_in_dialing.ldap.enable
search_in_dialing.ldap.priority search_in_dialing.local_directory.enable
search_in_dialing.local_directory.priority search_in_dialing.remote_phone_book.enable
search_in_dialing.remote_phone_book.priority shared_contact_list.url sip.authentication_for_xsi
sip.call_park_without_blf sip.cid_source.preference sip.dhcp.option120.mode sip.disp_incall_to_info
sip.dns_transport_type sip.escape_characters.enable sip.listen_mode sip.listen_port
sip.loopback.auto_answer.mode sip.loopback.enable sip.loopback_type sip.mac_in_ua sip.notify_reboot_enable
sip.pkt_loopback_directed_payload sip.pkt_loopback_encapsulated_payload sip.pkt_loopback_mode
sip.reg_surge_prevention sip.reliable_protocol.timerae.enable sip.request_validation.digest.list
sip.request_validation.digest.realm sip.request_validation.event sip.request_validation.source.list
sip.requesturi.e164.addglobalprefix sip.reserve_characters sip.rfc2543_hold sip.sdp_early_answer_or_offer
sip.send_keepalive_by_socket sip.send_response_by_request sip.skip_redundant_failover_addr
sip.sub_refresh_random sip.tcp_port_random_mode sip.terminate_notify_sub_delay_time sip.timer_t1 sip.timer_t2
sip.timer_t4 sip.tls_listen_port sip.trust_ctrl sip.unreg_with_socket_close sip.use_23_as_pound
sip.use_out_bound_in_dialog softkey.X.action softkey.X.enable softkey.X.label softkey.X.position
softkey.X.softkey_id softkey.X.use.call_failed softkey.X.use.conferenced softkey.X.use.connecting
softkey.X.use.dialing softkey.X.use.dialtone softkey.X.use.held softkey.X.use.hold softkey.X.use.idle
softkey.X.use.incoming_call softkey.X.use.on_talk softkey.X.use.ring_back softkey.X.use.transfer_connecting
softkey.X.use.transfer_ring_back static.auto_provision.aes_key_16.com static.auto_provision.aes_key_16.mac
static.auto_provision.aes_key_in_file static.auto_provision.attempt_before_failed
static.auto_provision.attempt_expired_time static.auto_provision.authentication.expired_time
static.auto_provision.config_version.com static.auto_provision.config_version.mac
static.auto_provision.connect.keep_alive static.auto_provision.custom.handset.protect
static.auto_provision.custom.protect static.auto_provision.custom.sync static.auto_provision.custom.sync.path
static.auto_provision.custom.upload_method static.auto_provision.dhcp_option.enable
static.auto_provision.dhcp_option.list_user6_options static.auto_provision.dhcp_option.list_user_options
static.auto_provision.dhcp_option.option60_value static.auto_provision.dns_resolv_nosys
static.auto_provision.dns_resolv_nretry static.auto_provision.dns_resolv_timeout
static.auto_provision.encryption.call_log static.auto_provision.encryption.config
static.auto_provision.encryption.directory static.auto_provision.flexible.begin_time
static.auto_provision.flexible.enable static.auto_provision.flexible.end_time
static.auto_provision.flexible.interval static.auto_provision.handset_configured.enable
static.auto_provision.inactivity_time_expire static.auto_provision.local_calllog.backup.enable
static.auto_provision.local_calllog.backup.path static.auto_provision.local_contact.backup.enable
static.auto_provision.local_contact.backup.path static.auto_provision.local_log.backup.append
static.auto_provision.local_log.backup.append.limit_mode
static.auto_provision.local_log.backup.append.max_file_size
static.auto_provision.local_log.backup.bootlog.upload_wait_time static.auto_provision.local_log.backup.enable
static.auto_provision.local_log.backup.path static.auto_provision.local_log.backup.upload_period
static.auto_provision.pnp_check_url.enable static.auto_provision.pnp_enable static.auto_provision.power_on
static.auto_provision.prompt.enable static.auto_provision.reboot_force.enable
static.auto_provision.repeat.enable static.auto_provision.repeat.minutes static.auto_provision.server.password
static.auto_provision.server.type static.auto_provision.server.url static.auto_provision.server.username
static.auto_provision.update_file_mode static.auto_provision.url_wildcard.pn
static.auto_provision.user_agent_mac.enable static.auto_provision.weekly.dayofweek
static.auto_provision.weekly.enable static.auto_provision.weekly_upgrade_interval static.autoprovision.X.code
static.autoprovision.X.com_aes static.autoprovision.X.mac_aes static.autoprovision.X.name
static.autoprovision.X.password static.autoprovision.X.url static.autoprovision.X.user
static.base.repeater_mode.enable static.bluetooth.function.enable static.configuration.url
static.custom_factory_configuration.url static.custom_mac_cfg.url
static.directory_setting.shared_contact.enable static.directory_setting.url
static.features.custom_factory_config.enable static.features.default_account
static.features.hide_zero_touch_url.enable static.features.network_test.check_policy
static.features.network_test.enable static.features.network_test.host static.features.network_test.period
static.features.network_unavailable_test.period static.firmware.url static.ice.enable static.local_log.enable
static.local_log.level static.local_log.max_file_size static.managementserver.enable
static.managementserver.password static.managementserver.periodic_inform_enable
static.managementserver.periodic_inform_interval static.managementserver.url static.managementserver.username
static.network.802_1x.anonymous_identity static.network.802_1x.client_cert_url
static.network.802_1x.eap_fast_provision_mode static.network.802_1x.identity
static.network.802_1x.md5_password static.network.802_1x.mode static.network.802_1x.proxy_eap_logoff.enable
static.network.802_1x.root_cert_url static.network.attempt_expired_time static.network.cdp.enable
static.network.cdp.packet_interval static.network.dhcp.option60type static.network.dhcp_host_name
static.network.dns.last_cache_expired static.network.dns.last_cache_expired.enable
static.network.dns.query_timeout static.network.dns.retry_times static.network.dns.ttl_enable
static.network.internet_port.gateway static.network.internet_port.ip static.network.internet_port.mask
static.network.internet_port.speed_duplex static.network.internet_port.type static.network.ip_address_mode
static.network.ipv6_icmp_v6.enable static.network.ipv6_internet_port.gateway
static.network.ipv6_internet_port.ip static.network.ipv6_internet_port.type static.network.ipv6_prefix
static.network.ipv6_primary_dns static.network.ipv6_secondary_dns static.network.ipv6_static_dns_enable
static.network.lldp.enable static.network.lldp.packet_interval static.network.mtu_value
static.network.pc_port.enable static.network.pc_port.speed_duplex static.network.port.http
static.network.port.https static.network.port.max_rtpport static.network.port.min_rtpport
static.network.preference static.network.primary_dns static.network.qos.audiotos static.network.qos.signaltos
static.network.redundancy.failback.timeout static.network.redundancy.mode static.network.secondary_dns
static.network.span_to_pc_port static.network.static_dns_enable static.network.static_nat.addr
static.network.static_nat.enable static.network.vlan.dhcp_enable static.network.vlan.dhcp_option
static.network.vlan.internet_port_enable static.network.vlan.internet_port_priority
static.network.vlan.internet_port_vid static.network.vlan.pc_port_enable static.network.vlan.pc_port_mode
static.network.vlan.pc_port_priority static.network.vlan.pc_port_vid static.network.vlan.vlan_change.enable
static.network.vpn_enable static.network.wifi.internet_port.gateway static.network.wifi.internet_port.ip
static.network.wifi.internet_port.mask static.network.wifi.internet_port.type
static.network.wifi.ip_address_mode static.network.wifi.ipv6_icmp_v6.enable
static.network.wifi.ipv6_internet_port.gateway static.network.wifi.ipv6_internet_port.ip
static.network.wifi.ipv6_internet_port.type static.network.wifi.ipv6_prefix
static.network.wifi.ipv6_primary_dns static.network.wifi.ipv6_secondary_dns
static.network.wifi.ipv6_static_dns_enable static.network.wifi.preference static.network.wifi.primary_dns
static.network.wifi.secondary_dns static.network.wifi.static_dns_enable static.openvpn.url
static.phone_setting.reserve_certs_enable static.security.ca_cert static.security.cn_validation
static.security.default_access_level static.security.default_ssl_method static.security.dev_cert
static.security.server_ssl_method static.security.trust_certificates static.security.user_name.admin
static.security.user_name.user static.security.user_name.var static.security.user_password
static.security.var_enable static.server_certificates.delete static.server_certificates.url
static.sip.nat_stun.enable static.sip.nat_stun.port static.sip.nat_stun.server static.sip.nat_turn.enable
static.sip.nat_turn.password static.sip.nat_turn.port static.sip.nat_turn.server static.sip.nat_turn.username
static.syslog.enable static.syslog.facility static.syslog.level static.syslog.prepend_mac_address.enable
static.syslog.server static.syslog.server_port static.syslog.transport_type static.trusted_certificates.delete
static.trusted_certificates.url static.usb.power.enable static.usbdisk.function.enable static.watch_dog.enable
static.web_item_level.url static.wifi.X.cipher_type static.wifi.X.eap_password static.wifi.X.eap_type
static.wifi.X.eap_user_name static.wifi.X.label static.wifi.X.password static.wifi.X.priority
static.wifi.X.security_mode static.wifi.X.ssid static.wifi.enable static.wifi.function.enable
static.wifi.show_scan_prompt static.wui.http_enable static.wui.https_enable static.zero_touch.enable
static.zero_touch.network_fail_delay_times static.zero_touch.network_fail_wait_times
static.zero_touch.wait_time super_search.recent_call super_search.url syslog.usb.enable
transfer.blind_tran_on_hook_enable transfer.dsskey_deal_type transfer.on_hook_trans_enable
transfer.semi_attend_tran_enable transfer.tran_others_after_conf_enable vcaccount.enable voice.ans_nb.enable
voice.cng voice.echo_cancellation voice.g726.aal2.enable voice.handfree.autoreset_spk_vol voice.handfree_send
voice.handset.autoreset_spk_vol voice.handset.tia4965.enable voice.handset_send
voice.headset.autoreset_spk_vol voice.headset.tia4965.enable voice.headset_send voice.jib.adaptive
voice.jib.max voice.jib.min voice.jib.normal voice.jib.wifi.adaptive voice.jib.wifi.max voice.jib.wifi.min
voice.jib.wifi.normal voice.rtcp.enable voice.rtcp_cname voice.rtcp_xr.enable voice.side_tone voice.tns.enable
voice.tone.autoanswer voice.tone.busy voice.tone.callwaiting voice.tone.congestion voice.tone.country
voice.tone.dial voice.tone.dialrecall voice.tone.info voice.tone.message voice.tone.ring
voice.tone.secondary_dial voice.tone.stutter voice.tone.stutter_dial_tone.apply_to_dnd.enable
voice.tone.stutter_dial_tone.apply_to_fwd.enable voice.tone.stutter_dial_tone.apply_to_vm.enable
voice.tone.stutterdial voice.vad voice_mail.message_key.mode voice_mail.number.X wallpaper_upload.url
wui.quick_login wui.secure_domain_list wui_lang.delete wui_lang.url wui_lang_note.url
`.trim().split(/\s+/);
