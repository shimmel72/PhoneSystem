# Branding and white label

## The platform's own name

**Settings → Branding** (platform administrator): one name, one colour and a
tab icon. Once a name is saved it is used everywhere:

- the portal's corner, the sign-in page and the browser tab,
- the label an authenticator app files the sign-in code under (unless
  `MFA_ISSUER` is set in `server/.env`, which still wins),
- the text with a sign-in code, and every email the platform sends as itself
  (ahead of `PLATFORM_NAME` in `server/.env`).

Until a name is saved nothing changes: the portal keeps saying "Skyway" and
the emails keep using `PLATFORM_NAME` (or "Cloud Pathway"), exactly as before
the update.

The tab icon must be a PNG or ICO file, square, up to 256 KB. SVG is refused:
an SVG file can carry script, and one served from the portal's own address
could run with the portal's privileges.

People who already added the portal to an authenticator app keep the old
label on that entry; only new set-ups get the new name. Their codes keep
working either way.

## A reseller's logo

A reseller administrator uploads their logo under **Settings → Branding**
(PNG or JPEG, up to 512 KB). It shows in the portal's corner for their staff
and, for a wholesale reseller, their customers; and on their own sign-in
address, below.

## A reseller's own sign-in address

A reseller can have its customers sign in at an address of its own, such as
`portal.resellerco.com`, which shows the reseller's logo and name instead of
the platform's. Three things are needed, in this order. The first is the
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

The portal's nginx configuration (`/etc/nginx/conf.d/portal.conf`, see
[deploy-centos10.md §5](deploy-centos10.md#5-nginx-tls-selinux-and-the-firewall))
answers one name. Add the reseller's name to both `server_name` lines:

```nginx
server_name portal.example.com portal.resellerco.com;
```

Then get a certificate for it. certbot adds it to nginx and renews it with the
others:

```bash
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d portal.resellerco.com
```

If certbot asks which server block to install it in, pick the portal's. Open
`https://portal.resellerco.com` in a browser: it should show the portal's
sign-in page with a valid padlock.

This step is done by hand, not by the portal, on purpose: certbot changes the
web server's configuration, and a mistake there takes the portal down for
everybody, not only for that reseller.

### 3. Tell the portal (Settings → Branding)

Under **A reseller's own sign-in address**, choose the reseller, type
`portal.resellerco.com` and save. Reload the address in the browser: the
sign-in page now shows the reseller's logo and name.

### Removing it

Clear the address in Settings → Branding and save. Then remove the name from
`server_name` in nginx and the certificate:

```bash
sudo certbot delete --cert-name portal.resellerco.com
sudo nginx -t && sudo systemctl reload nginx
```

## What white label does not change

Phones register to the platform's SIP address, and links in emails point at
`PUBLIC_BASE_URL`. A reseller's customers can sign in at the reseller's
address, but the switch and the email links stay on the platform's.
