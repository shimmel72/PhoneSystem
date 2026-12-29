/** Asks before a call that can cost a lot. The number is read from where the worker put it, not from the address of this window. */
const id = location.hash.slice(1);
const $ = (what) => document.getElementById(what);
chrome.storage.session.get('asking').then(({ asking }) => {
  if (asking?.id === id) $('number').textContent = self.CallingNumbers.pretty(asking.number);
  else close();
});
$('no').addEventListener('click', () => close());
$('yes').addEventListener('click', async () => {
  $('yes').disabled = true;
  const said = await chrome.runtime.sendMessage({ yes: id });
  $('status').textContent = said.text;
  $('no').textContent = 'Close';
  if (said.ok) setTimeout(close, 4000);
});
$('no').focus();
