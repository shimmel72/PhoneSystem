# Connecting the portal to a real Asterisk

Out of the box `ASTERISK_DRIVER=mock` runs a simulated switch: channels come
and go, registrations report state, CDRs accumulate. That is enough to demo and
develop against. This document covers pointing it at a real PBX.

There are two independent halves, and you can adopt them one at a time:

1. **Configuration** — how Asterisk learns about the extensions the portal
   manages (realtime database, or generated flat files).
2. **Control and telemetry** — how the portal sees live channels and issues
   commands (AMI).

---

## 1. Configuration

### Option A — realtime (recommended)

`schema.sql` creates three views shaped exactly like Asterisk's PJSIP realtime
tables, built from the portal's own `extensions` table:

- `ps_endpoints` — id, context (`tenant-<id>`), codecs, callerid, transport
- `ps_auths` — username/password per endpoint
- `ps_aors` — contact limits and qualify settings

Because they're views, an extension created in the portal is visible to
Asterisk on its next lookup — no file generation, no reload.

Point Asterisk at the database with ODBC:

**`res_odbc.conf`**
```ini
[portal]
enabled   => yes
dsn       => portal
pre-connect => yes
```

**`extconfig.conf`**
```ini
[settings]
ps_endpoints => odbc,portal
ps_auths     => odbc,portal
ps_aors      => odbc,portal
```

**`sorcery.conf`**
```ini
[res_pjsip]
endpoint = realtime,ps_endpoints
auth     = realtime,ps_auths
aor      = realtime,ps_aors
```

SQLite works for a lab via the SQLite ODBC driver. For production, run the
portal on Postgres (the schema ports directly) and let Asterisk read the same
database with the Postgres ODBC driver.

### Option B — generated flat files

If you'd rather keep Asterisk on files, the portal renders them per tenant:

```bash
curl -H "Authorization: Bearer $TOKEN" \
  "localhost:4000/api/system/config/pjsip?tenantId=1"    > /etc/asterisk/pjsip.d/acme.conf

curl -H "Authorization: Bearer $TOKEN" \
  "localhost:4000/api/system/config/dialplan?tenantId=1" > /etc/asterisk/extensions.d/acme.conf

asterisk -rx "pjsip reload"
```

The same output is visible in the portal under **Settings → Generated Asterisk
configuration**, which is a good way to show a customer what their clicks
actually produce.

---

## 2. Control and telemetry (AMI)

**`manager.conf`**
```ini
[general]
enabled = yes
port    = 5038
bindaddr = 127.0.0.1

[portal]
secret  = use-a-real-secret
deny    = 0.0.0.0/0.0.0.0
permit  = 127.0.0.1/255.255.255.255
read    = system,call,cdr,reporting,agent
write   = system,call,originate
```

Then in `server/.env`:

```ini
ASTERISK_DRIVER=ami
AMI_HOST=127.0.0.1
AMI_PORT=5038
AMI_USER=portal
AMI_PASSWORD=use-a-real-secret
```

The client (`server/src/services/ami.js`) is a ~120-line implementation of the
AMI line protocol — no dependency — with auto-reconnect. The driver
(`server/src/services/asterisk.js`) uses it for:

| Portal feature | AMI action / event |
|---|---|
| Live calls | `CoreShowChannels`, `Newchannel`, `Newstate`, `Hangup` |
| Registrations | `PJSIPShowEndpoints` |
| Click-to-call | `Originate` |
| Hang up a channel | `Hangup` |
| Reload config | `Command: pjsip reload` |
| CDR capture | `Cdr` event → rated and stored |

### Tenancy on the switch

Each tenant gets its own dialplan context, `tenant-<id>`, and endpoints are
named `<tenant-slug>-<extension>` (e.g. `acme-1001`). The portal derives the
tenant from the context on inbound AMI events, so **calls cannot leak between
tenants even if two customers use the same extension number** — 1001 exists in
every account and never collides.

---

## 3. Inbound calls from your carrier

Trunks land in a `from-pstn` context that hands off to the tenant that owns the
dialled DID. There are two ways to get one, and which you want follows from
§1 — whether Asterisk can reach the portal's database.

**On generated files**, fetch it like any other config:

```bash
curl -H "Authorization: Bearer $TOKEN" \
  "$PORTAL/api/system/config/from-pstn" > /etc/asterisk/extensions.d/from-pstn.conf
```

Every DID is written out explicitly, in each of the forms a carrier might
present it, routed to the account that owns it. Refetch when numbers move.

**On realtime**, the number can be resolved as the call arrives, so nothing
needs regenerating:

```ini
[from-pstn]
exten => _X.,1,NoOp(Inbound ${EXTEN})
 same => n,Set(TENANT=${ODBC_TENANT_FOR_DID(${EXTEN})})
 same => n,GotoIf($["${TENANT}" = ""]?nowhere)
 same => n,Goto(tenant-${TENANT},${EXTEN},1)
 same => n(nowhere),Playback(ss-noservice)
 same => n,Hangup()
```

The generated per-tenant dialplan (`/api/system/config/dialplan`) already
contains the matching `exten => +1216555xxxx` entries that route each number to
its extension, ring group, queue or IVR.

---

## 4. Recording and voicemail

- `call_recording` on an extension (`off | inbound | outbound | all`) is
  rendered into the endpoint as a `set_var`, and the dialplan applies
  `MixMonitor` accordingly.
- Voicemail boxes live per tenant: `VoiceMail(<ext>@tenant-<id>)`, so mailbox
  numbers are also isolated per account.
- `vm_to_email` maps to the `email` attribute in `voicemail.conf` (or the
  realtime `voicemail` table).

---

## 5. Checklist for going live

- [ ] `JWT_SECRET` set to a real random value, `DEMO_MODE=false`
- [ ] AMI user restricted to localhost, with a strong secret
- [ ] TLS terminated in front of the portal; `SIP_ROOT_DOMAIN` set
- [ ] SIP secrets encrypted at rest (they are plaintext today so the portal can
      display them for provisioning)
- [ ] Postgres instead of SQLite if you're past a few hundred tenants
- [ ] `max_channels` per tenant enforced on the switch as well as in the portal
- [ ] Rate decks reviewed — the seeded ones are illustrative, not real carrier
      pricing
- [ ] `npm run doctor` green on the target host — in particular that
      `better-sqlite3` loads on the Node the service actually runs under
