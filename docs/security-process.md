# Keeping the server patched

Once a month, and the same day whenever a serious advisory is published for
something the server runs. It takes about half an hour, most of it waiting.
Pick a quiet time: two steps restart services, and phones re-register within
a minute of Asterisk coming back.

Security problems found by somebody else are reported as
[SECURITY.md](../SECURITY.md) says.

## What is watched for you

- **Every push and every Monday**, the CI run on GitHub includes *Dependency
  audit*: `npm audit` against the packages the portal runs with. It reports
  and never fails the build. Open the latest run under the repository's
  **Actions** tab and read that step.
- **Dependabot** opens a pull request each Monday grouping the week's minor
  and patch updates of the portal's packages and of the CI actions. Major
  versions are never proposed; they are upgraded on purpose.

### Reading the audit

Each finding names a package, a severity and the fix version.

| Severity | What to do |
|---|---|
| critical, high | Update this week. If the package is only used by something you do not run (the advisory says which function), note why and wait for the routine update. |
| moderate | Take it in the next monthly routine. |
| low | Take it when Dependabot proposes it. |

"No fix available" means waiting for the package's maintainer; read whether
the vulnerable part is reachable from the portal (most are in tools used only
at build time, which never reach the server, because `update.sh` installs
production packages only).

## The monthly routine (CentOS Stream / RHEL / Rocky / Alma)

Each block is typed on the server.

### 1. Take a backup

```bash
cd /opt/phonesystem/app
sudo node scripts/backup.mjs
```

### 2. Operating system packages

```bash
sudo dnf check-update                 # what is waiting; nothing changes yet
sudo dnf -y upgrade --refresh         # apply it
sudo dnf needs-restarting -r          # says whether a reboot is needed
```

If the last command says a reboot is needed (a new kernel, glibc, openssl or
systemd), reboot at your quiet time:

```bash
sudo systemctl reboot
```

Everything starts again by itself. Afterwards: `sudo node
scripts/asterisk-doctor.mjs`.

Node.js from NodeSource is upgraded by `dnf upgrade` within its major version
(24.x). After it changes, check the native database module still matches:

```bash
cd /opt/phonesystem/app && npm run doctor
sudo systemctl restart phonesystem
```

### 3. The portal's own packages

Updated from `main` by the normal update, which installs exactly what the
lockfile says:

```bash
cd /opt/phonesystem/app && sudo ./scripts/update.sh
```

Merge the week's Dependabot pull request first (after its CI run passes), so
the update brings it.

### 4. Asterisk

Asterisk 22 is built from source (deploy-centos10.md §6), so `dnf` does not
update it. Check the version running against the newest 22.x release:

```bash
sudo asterisk -rx "core show version"
```

Then read the security advisories at
<https://www.asterisk.org/downloads/security-advisories/> for anything newer
than that version. Update when there is an advisory for a module you use
(`res_pjsip*`, `chan_pjsip`, `app_voicemail`, `res_http_websocket` are the
ones exposed to the internet), or every few months otherwise:

```bash
OLD=/usr/src/asterisk-$(sudo asterisk -rx "core show version" | awk '{print $2}')   # the build running now
cd /usr/src
sudo wget -N https://downloads.asterisk.org/pub/telephony/asterisk/asterisk-22-current.tar.gz
sudo tar xzf asterisk-22-current.tar.gz && cd "$(ls -d asterisk-22.*/ | sort -V | tail -1)"
sudo cp "$OLD/menuselect.makeopts" .     # keep the modules chosen last time
sudo ./configure --with-jansson-bundled --with-pjproject-bundled
sudo make menuselect.makeopts
sudo make -j"$(nproc)" && sudo make install      # NOT make samples: it overwrites /etc/asterisk
sudo systemctl restart asterisk
sudo node /opt/phonesystem/app/scripts/asterisk-doctor.mjs
```

If calls fail afterwards, the previous build is still in `$OLD`:
`cd "$OLD" && sudo make install && sudo systemctl restart asterisk`.

### 5. Check

```bash
sudo node /opt/phonesystem/app/scripts/asterisk-doctor.mjs
sudo fail2ban-client status
```

Place one test call in and one out.

## Major versions

A major upgrade of Node (24 to 26), of a portal package, or of Asterisk (22 to
the next) is a project, not a patch: try it on a staging copy first
(deploy-centos10.md, *Trying a release on a staging copy first*).
