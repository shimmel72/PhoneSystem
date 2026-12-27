/**
 * Every setting this project's Fanvil templates write, or have written.
 *
 * Not a list of what a Fanvil reads. Fanvil publishes none, so a name missing
 * from here may be perfectly good, and a name that is here has still not been
 * confirmed by the maker. It exists to catch a typing mistake: RegisterUserr
 * is one letter from a name the phone is known to export, and without this a
 * Fanvil was the one make where that went unmentioned.
 *
 * Named by where a setting sits, the way lib/phone-file-readers.js does, with
 * a list's number left out. A test renders the shipped templates and fails if
 * one writes a name that is not here.
 */
export const FANVIL_PARAMETER_NAMES = {
  fanvil: [
    'Version', 'ap.DefaultPassword', 'ap.DefaultUsername', 'ap.FlashInterval', 'ap.FlashMode', 'ap.FlashProtocol',
    'ap.FlashServerIP', 'ap.SaveProvisionInfo', 'call.port[].EnableIntercom', 'call.port[].IntercomBarge',
    'call.port[].IntercomMute', 'call.port[].IntercomTone', 'dsskey.SidekeyConfig1[].Title',
    'dsskey.SidekeyConfig1[].Type', 'dsskey.SidekeyConfig1[].Value', 'dsskey.dssSide[].Fkey[].Title',
    'dsskey.dssSide[].Fkey[].Type', 'dsskey.dssSide[].Fkey[].Value', 'dsskey.internal[].Fkey[].Title',
    'dsskey.internal[].Fkey[].Type', 'dsskey.internal[].Fkey[].Value', 'mm.RTPKeepAlive', 'mm.VAD',
    'phone.date.DSTEndHour', 'phone.date.DSTEndMon', 'phone.date.DSTEndWday', 'phone.date.DSTEndWeek',
    'phone.date.DSTMinOffset', 'phone.date.DSTStartHour', 'phone.date.DSTStartMon', 'phone.date.DSTStartWday',
    'phone.date.DSTStartWeek', 'phone.date.DST_Fixed_Type', 'phone.date.EnableSNTP', 'phone.date.Enable_DST',
    'phone.date.SNTPServer', 'phone.date.TimeZone', 'phone.date.TimeZoneName', 'phone.xmlContact[].Addr',
    'phone.xmlContact[].BindLine', 'phone.xmlContact[].Name', 'phone.xmlContact[].PassWd', 'phone.xmlContact[].Sipline',
    'phone.xmlContact[].UserName', 'sip.line[].DisplayName',
    'sip.line[].EnableReg', 'sip.line[].EnableRport', 'sip.line[].MWINum', 'sip.line[].MediaCrypto',
    'sip.line[].NATUDPUpdate', 'sip.line[].PhoneNumber', 'sip.line[].PickupNum', 'sip.line[].RegisterAddr',
    'sip.line[].RegisterPort', 'sip.line[].RegisterPswd', 'sip.line[].RegisterTTL', 'sip.line[].RegisterUser',
    'sip.line[].Transport', 'sip.line[].UDPUpdateTTL', 'sip.line[].VoiceCodecMap',
  ],
  'fanvil-legacy': [
    'AUTOUPDATE_CONFIG_MODULE.Download_Interval', 'AUTOUPDATE_CONFIG_MODULE.Download_Mode',
    'AUTOUPDATE_CONFIG_MODULE.Download_Password', 'AUTOUPDATE_CONFIG_MODULE.Download_Protocol',
    'AUTOUPDATE_CONFIG_MODULE.Download_Server_IP', 'AUTOUPDATE_CONFIG_MODULE.Download_Username',
    'AUTOUPDATE_CONFIG_MODULE.Save_Provision_Info', 'DSP_CONFIG_MODULE.RTP_Keep_Alive',
    'GLOBAL_CONFIG_MODULE.DST_End_Hour', 'GLOBAL_CONFIG_MODULE.DST_End_Mon', 'GLOBAL_CONFIG_MODULE.DST_End_Wday',
    'GLOBAL_CONFIG_MODULE.DST_End_Week', 'GLOBAL_CONFIG_MODULE.DST_Fixed_Type', 'GLOBAL_CONFIG_MODULE.DST_Min_Offset',
    'GLOBAL_CONFIG_MODULE.DST_Start_Hour', 'GLOBAL_CONFIG_MODULE.DST_Start_Mon', 'GLOBAL_CONFIG_MODULE.DST_Start_Wday',
    'GLOBAL_CONFIG_MODULE.DST_Start_Week', 'GLOBAL_CONFIG_MODULE.Enable_DST', 'GLOBAL_CONFIG_MODULE.Enable_SNTP',
    'GLOBAL_CONFIG_MODULE.SNTP_Server', 'GLOBAL_CONFIG_MODULE.Time_Zone', 'GLOBAL_CONFIG_MODULE.Time_Zone_Name',
    'SIP_CONFIG_MODULE.SIP_Line_List.SIP_Line_List_Entry[].Display_Name',
    'SIP_CONFIG_MODULE.SIP_Line_List.SIP_Line_List_Entry[].Enable_Reg',
    'SIP_CONFIG_MODULE.SIP_Line_List.SIP_Line_List_Entry[].Enable_Rport',
    'SIP_CONFIG_MODULE.SIP_Line_List.SIP_Line_List_Entry[].MWI_Num',
    'SIP_CONFIG_MODULE.SIP_Line_List.SIP_Line_List_Entry[].Media_Crypto',
    'SIP_CONFIG_MODULE.SIP_Line_List.SIP_Line_List_Entry[].NAT_UDPUpdate',
    'SIP_CONFIG_MODULE.SIP_Line_List.SIP_Line_List_Entry[].Phone_Number',
    'SIP_CONFIG_MODULE.SIP_Line_List.SIP_Line_List_Entry[].Register_Addr',
    'SIP_CONFIG_MODULE.SIP_Line_List.SIP_Line_List_Entry[].Register_Port',
    'SIP_CONFIG_MODULE.SIP_Line_List.SIP_Line_List_Entry[].Register_Pswd',
    'SIP_CONFIG_MODULE.SIP_Line_List.SIP_Line_List_Entry[].Register_TTL',
    'SIP_CONFIG_MODULE.SIP_Line_List.SIP_Line_List_Entry[].Register_User',
    'SIP_CONFIG_MODULE.SIP_Line_List.SIP_Line_List_Entry[].Transport',
    'SIP_CONFIG_MODULE.SIP_Line_List.SIP_Line_List_Entry[].UDPUpdate_TTL',
    'SIP_CONFIG_MODULE.SIP_Line_List.SIP_Line_List_Entry[].VoiceCodecMap', 'TELE_CONFIG_MODULE.Enable_Intercom',
    'TELE_CONFIG_MODULE.Intercom_Barge', 'TELE_CONFIG_MODULE.Intercom_Mute', 'TELE_CONFIG_MODULE.Intercom_Tone',
    'Version',
  ],
};
