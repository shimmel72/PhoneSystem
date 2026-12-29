# Branding and white label

## The platform's own name

**Settings → Branding** (platform administrator): one name, one colour and a
tab icon. Once a name is saved it is used everywhere:

- the portal's corner, the sign-in page, the page a welcome or
  reset-password link opens, and the browser tab,
- the web app when somebody installs it on a phone or a desktop (with the tab
  icon as its picture if that is a PNG of at least 144 by 144, otherwise the
  first letter of the name in the chosen colour; a copy already installed
  changes when its browser next checks, which can take a day),
- the label an authenticator app files the sign-in code under (unless
  `MFA_ISSUER` is set in `server/.env`, which still wins),
- the text with a sign-in code, and every email the platform sends as itself
  (ahead of `PLATFORM_NAME` in `server/.env`),
- the name in an email's From line, when `MAIL_FROM` is a bare address (one
  already written as `Name <address>` is left as it is).

A name a reseller already trades under cannot be chosen: that reseller's
emails would be taken for the platform's.

Until a name is saved nothing changes: the portal keeps saying "Skyway" and
the emails keep using `PLATFORM_NAME` (or "Cloud Pathway"), exactly as before
the update.

The tab icon must be a PNG or ICO file, square, up to 256 KB. SVG is refused:
an SVG file can carry script, and one served from the portal's own address
could run with the portal's privileges.

People who already added the portal to an authenticator app keep the old
label on that entry; only new set-ups get the new name. Their codes keep
working either way.

## Whose name a customer sees

A **wholesale** reseller is its customers' provider, so their emails, the
portal, the page their welcome link opens and a new authenticator entry carry
the reseller's name (its brand name, or its company name if it has set none).

Under **Co-Op** and **revenue share** the platform is the provider, whatever
brand name the reseller has typed, so all of those carry the platform's name.
The reseller's own staff still see their own name and logo in their console.

`MFA_ISSUER`, where it is set in `server/.env`, is used for everybody.

## A reseller's logo

A reseller administrator uploads their logo under **Settings → Branding**
(PNG or JPEG, up to 512 KB). It shows in the portal's corner for their staff
and, for a wholesale reseller, their customers; and on their own sign-in
address, below.

## A reseller's own sign-in address

A reseller can have its customers sign in at an address of its own, such as
`portal.resellerco.com`, which shows the reseller's logo and name instead of
the platform's. This is for a wholesale reseller: at the address of a Co-Op or
revenue-share reseller the sign-in page shows the platform's name, like their
emails. Three things are needed, in this order. The first is the
reseller's; the other two are typed on the server.

### 1. DNS (the reseller does this)

At their DNS provider, a record pointing the name at this server:

```
portal.resellerco.com.   CNAME   portal.example.com.
```

(or an A record with the server's IP address). Check it has taken before going
on — this should print the server's address:

```bash
dig +short portal.resellerco.com
```

### 2. A certificate and nginx (on the server)

Each reseller address gets **its own** `server` block in nginx, with its own
certificate. Do not add the reseller's name to the portal's existing block:
certbot would then put the reseller's certificate on that block, and every
browser opening the portal's own address would get a certificate error.

Create `/etc/nginx/conf.d/reseller-portal.resellerco.com.conf` (one file per
reseller address; replace the name in all four places):

```nginx
server {
    listen 80;
    server_name portal.resellerco.com;
    location / {
        proxy_pass         http://127.0.0.1:4000;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
    }
}
```

Everything the portal does works through that block, the
[live connection](live-connection.md) included.

Then let certbot get the certificate and turn that block into an HTTPS one
(it adds the `listen 443 ssl` lines and the redirect to this file only):

```bash
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d portal.resellerco.com
```

Check both addresses afterwards — each must show a valid padlock with its own
name:

```bash
curl -sI https://portal.resellerco.com/ | head -1
curl -sI https://portal.example.com/ | head -1
```

Add `client_max_body_size 25m;` inside the HTTPS block certbot wrote if the
reseller's customers will upload faxes or greetings there, as the portal's own
block has.

This step is done by hand, not by the portal, on purpose: certbot changes the
web server's configuration, and a mistake there takes the portal down for
everybody, not only for that reseller.

### 3. Tell the portal (Settings → Branding)

Under **A reseller's own sign-in address**, choose the reseller, type
`portal.resellerco.com` and save. Reload the address in the browser: the
sign-in page now shows the reseller's logo and name.

### Removing it

Clear the address in Settings → Branding and save. Then remove that
reseller's own nginx file and its certificate (nothing else uses either):

```bash
sudo rm /etc/nginx/conf.d/reseller-portal.resellerco.com.conf
sudo certbot delete --cert-name portal.resellerco.com
sudo nginx -t && sudo systemctl reload nginx
```

## What white label does not change

Phones register to the platform's SIP address, and links in emails point at
`PUBLIC_BASE_URL`. A reseller's customers can sign in at the reseller's
address, but the switch and the email links stay on the platform's.
