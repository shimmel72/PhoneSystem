# Yealink handsets, and which template provisions them

Five templates cover the Yealink range. This is the table for looking up a
handset somebody is holding.

---

## Read this first: what could not be checked from here

**Yealink's own YMCS supported-device list was not reachable** when most of
this was written, so the list below is *not* a transcription of Yealink's
document and must not be read as one. The T8x row is newer and does come from
Yealink's own pages: the
[T87W datasheet](https://support.yealink.com/docs/sip-t87w/yealink-sip-t87w-datasheet/8ff1cfd14e074150997c07aa50dbd45d),
which says the T73U, T73W, T74U, T74W, T77U, T85W and T87W run the same firmware, and the
[line key page](https://support.yealink.com/document-detail/fc3c5000bd624b3aae4561ef2420ded4),
which gives the T8 models the same key settings. **No T8 has been tried with it.**

What it is built from:

- the model directory of [FusionPBX's Yealink provisioning
  templates](https://github.com/fusionpbx/fusionpbx/tree/master/resources/templates/provision/yealink),
  a maintained open-source set covering the range;
- FusionPBX's own `W60B` and `CP925` templates, read directly, to check what
  actually differs between a desk phone, a DECT base and a conference phone
  rather than assuming it.

**Before provisioning a fleet, check the model against YMCS yourself.** A
handset YMCS does not manage can still be provisioned by pointing it at the
server URL by hand — it just cannot be redirected there automatically.

The one substantive thing that *was* verified: a W60B base station's account
parameters are byte-for-byte a desk phone's — `account.1.enable`,
`.label`, `.display_name`, `.auth_name`, `.user_name`, `.password`,
`.sip_server.1.address`. That is why one account block serves all the
templates, and it is a checked fact rather than an inference.

---

## The lookup

| Handset | Template |
|---|---|
| T30, T30P, T31, T31P, T31G, T31W | **T4x / T5x series** |
| T33P, T33G, T34W | **T4x / T5x series** |
| T40G, T40P, T41P, T41S, T42G, T42S, T42U | **T4x / T5x series** |
| T43U, T44W, T46G, T46S, T46U, T48G, T48S, T48U | **T4x / T5x series** |
| T52S, T53, T53W, T54S, T54W, T57W | **T4x / T5x series** |
| T73U, T73W, T74U, T74W, T77U | **T4x / T5x series** |
| T85W, T87W, T88W, T88V | **T8x series** |
| T56A, T58A, T58V, T58W, T58W Pro, VP59 | **T58W / T58W Pro** |
| W60B, W70B, W80B / W80DM, W90B / W90DM | **DECT bases** |
| CP920, CP925, CP935W, CP960, CP965 | **Conference phones** |

Legacy models — T19P, T20P, T21P, T22P, T23G, T26P, T27G, T28P, T29G, T38G,
T49G, VP530, W52P, W56P — take the **T4x / T5x series** template too, since it
carries the pre-V81 parameter names. They are long out of support and most are
not YMCS-manageable; provision them by hand.

## Why five and not fifty

Every row in the phone-models table stores its **own copy** of the template
text. Fifty models would be fifty copies of the same file to keep in step, and
one corrected parameter would be fifty edits — so a template covers a family,
and the family is drawn where the file genuinely differs:

| | What is different about it |
|---|---|
| **T4x / T5x series** | physical line keys, so the park orbit renders |
| **T8x series** | the same settings without the ones only V80 and earlier read, which no T8 ever ran |
| **T58W / T58W Pro** | Android firmware; never ran V80, and has DECT/Wi-Fi/multi-account settings this file does not touch |
| **DECT bases** | no keys at all |
| **Conference phones** | no lamp field, so no BLF |

Handsets within a family differ only in how many keys they have, and a Yealink
ignores keys past its last one — a T31G given ten park keys uses the two it
has.

**The model string is a key, not a label.** The upgrade path matches a shipped
template to the row it already installed on `(vendor, model)`, so renaming
`T4x / T5x series` to something more descriptive would orphan the existing row
on every deployment and insert a duplicate beside it. Coverage goes in the
notes, which the Phone provisioning list now shows under each name.

## What none of these do

- **Pair a DECT handset.** The base registers to the switch and rings nothing
  until a handset is paired at the base itself. This is the usual reason a
  W-series install looks broken.
- **Provision more than one account per device row.** A W80B holds a hundred;
  this platform writes `account.1`. More than that is set by hand.
- **Set the admin password.** Deliberate — see the note at the top of
  `server/src/data/phone-models.js`.
- **Configure Wi-Fi or Bluetooth.**

## If a phone fetches its file and nothing changes

Check the firmware in the User-Agent on the **Last fetched** column before
suspecting the credentials. A Yealink silently discards a parameter it does not
recognise, so a file written for the wrong firmware family downloads
perfectly, applies nothing, and reports no error — which looks exactly like
provisioning that never ran.
