/** Which dialect a phone's file is written in, by its first element or its first line. */
export function dialectOf(text) {
  const start = String(text ?? '').replace(/<!--[\s\S]*?-->/g, '').replace(/<\?xml[^>]*\?>/, '').trim();
  if (start.startsWith('#') || /^[\w.[\]]+\s*=/.test(start)) return 'yealink';
  const root = /^<([\w-]+)/.exec(start)?.[1];
  return {
    PHONE_CONFIG: 'polycom', polycomConfig: 'polycom', APPLICATION: 'polycom', gs_provision: 'grandstream', sysConf: 'fanvil',
    VOIP_CONFIG_FILE: 'fanvil-legacy', settings: 'snom', 'phone-settings': 'snom', 'flat-profile': 'cisco', device: 'cisco',
  }[root] ?? null;
}
