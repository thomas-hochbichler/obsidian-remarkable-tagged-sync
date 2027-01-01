# Privacy

Short version: **the plugin has no telemetry and never will.** Nothing about how you use it is
collected, counted or sent anywhere. The only personal data that reaches me at all comes from
buying a licence or from writing to me.

Responsible for this processing (controller, Art. 4 No. 7 GDPR): hochbichler.com - IT Services e.U.,
owner Thomas Hochbichler, Rapoldeck 58, 3335 Weyer, Austria, support@hochbichler.com. Full contact
details: [IMPRESSUM.md](./IMPRESSUM.md).

## 1. What the plugin sends, and when

### Your own accounts and devices: the reMarkable cloud, your tablet, a transcription backend, Zotero, Readwise, Todoist

These are your own accounts, used on your instruction: the reMarkable cloud (or, with Pro, your
tablet over your own network), any transcription backend you configure, and your Zotero library,
your Readwise library and your Todoist account if you connect them. They are described in detail in the README's
[Network use](./README.md#network-use) section, which is the authoritative list. Nothing there
goes to me.

When you [send a file from your vault](./README.md#send-from-the-vault), the PDF you send — and with
a note, its text and the images it embeds — goes to your own reMarkable account, or, with Pro, to
your tablet over your own network. Nothing of it goes to me.

### Todoist — only if you connect it

With *Connect tasks to Todoist* switched on and your own API token added, the plugin exchanges tasks with
**`api.todoist.com`**. It is off at first.

| | |
|---|---|
| **What is sent** | the open tasks listed under Actions in your notes, or only those with the tag you name: their words, due date and tags, and a link to the note with the names of your vault, its folders and the note. Later, what changes on them |
| **What is not sent** | your handwriting, page images, the rest of a transcript, and tasks you typed into other notes |
| **What comes back** | the changes in your Todoist account, the first time all its open tasks, its list of projects, and your user record, to tell which account the token belongs to |
| **What the plugin keeps** | in `data.json`: the task lines of your notes as last compared; for each task it sent, Todoist's id, its words, due date, labels and state; the id of your account, a fingerprint of the token (never the token) and how far it has read; the project and the tag you chose. Everything else in the answers is dropped |
| **When** | every five minutes while Obsidian is open, shortly after you change a synced note, and after each sync |
| **Where it goes** | to Todoist's servers in the United States, under [Todoist's own privacy policy](https://www.todoist.com/privacy). You hold that account yourself; nothing of it reaches me |
| **How to end it** | switch it off, and nothing more is sent. The tasks already in Todoist stay there until you delete them, and you can revoke the token in Todoist |

Tagged Sync is not created by, affiliated with, or supported by Todoist.

### The licence check

If, and only if, you use a paid feature, the plugin contacts **`polar.sh`** to check that your
licence key is valid.

| | |
|---|---|
| **When** | when you enter your key or press *Deactivate this vault*, and otherwise only on the path of a paid feature — a sync, re-transcribe or frontmatter run while a cloud transcription backend is selected, or adding a second tag mapping |
| **How often** | at most **once every 7 days**. A valid answer is remembered; between checks nothing is sent |
| **Never** | if you have not bought and are not in the trial. A free user causes **no** call to `polar.sh`, ever |
| **What is sent** | your licence key, the activation id of this vault, and the public organization id of the plugin. **No email address, no note content, no usage statistics.** Whenever this vault activates the key — when you enter it, and again if its activation is lost — the call also sends this vault's name, so you can tell your devices apart in Polar |
| **What Polar sees** | the above, plus — unavoidably, as with any web request — your IP address and the time of the request |

If `polar.sh` cannot be reached, nothing happens: the last valid answer carries for 30 days, and
after that the settings tab says so and Pro keeps working. Silence never locks the plugin.

### The trial — one call to `taggedsync.com`, on the click

There is no key, no email and no account. Pressing **Start free trial** contacts **`taggedsync.com`**
once, which issues the trial: it answers with the start date, signed, and the plugin checks that
signature on every load. Without a connection nothing starts, and the plugin says so.

| | |
|---|---|
| **When** | only when you press *Start free trial*. Never on load, never on sync, never unless you press it |
| **What is sent** | a 12-character hash (SHA-256) of the id Obsidian gave this vault. **No vault name, no path, no note content, no email address, no licence key.** The id itself never leaves your machine, and the hash cannot be turned back into it |
| **What the server keeps** | per hash: the date the trial was first issued, the date it was last asked for, and how many times. Nothing else — no IP address is stored beyond Cloudflare's ordinary request logs, which are Cloudflare's, as with any web request |
| **Why** | so the trial is 14 days per vault whatever happens to `data.json`: a deleted or edited start date, or a reinstalled plugin, gets the original date back rather than a new trial. That is the whole purpose; the counter is what makes it possible, not a separate measurement |
| **Legal basis** | my legitimate interest in a trial that ends, Art. 6(1)(f) GDPR. The hash is not linked to a person by anything on the server; a vault id is a random string Obsidian makes up |
| **How long** | indefinitely, because the trial is per vault and there is no later date at which "this vault already had its trial" stops being true. If you write to me with your vault's hash — the plugin keeps it in `data.json` as `trialVault`, beside the date — I delete the row |

The plugin contains no other call to a server of mine.

## 2. What is stored on your own machine

Your licence key, the activation id, the date of the last successful check, the trial start date
and its signature are stored in the plugin's `data.json`, inside your vault, next to the reMarkable device token that
is already there — as is your Zotero API key, if you set one up, and the record of what you sent
from the vault: the file's path in your vault, the document's id on the tablet, its name there and
the date. So is the record of the tasks you sent to Todoist, if you connect it. Your Readwise access token and your Todoist API token are not in that file: they sit in Obsidian's Keychain on each computer, encrypted by your operating system, and are never synced. That file is yours. If your vault is synced, the file travels with it — which is
intended, because one vault is one activation.

## 3. What I store when you buy

**Polar Software Inc. is the seller** and runs the checkout. Polar collects your email address,
payment and tax data as its own controller, under
[Polar's privacy policy](https://polar.sh/legal/privacy). I never see your card details.

Separately from Polar, I keep a **minimal buyer list** of my own:

| Field | Why |
|---|---|
| email address | to reach you if a key has to be re-issued |
| order id and date | to match a key to a purchase |
| licence key | so a key can be re-issued if Polar disappears |

- **Purpose and legal basis:** performing and administering the licence contract, Art. 6(1)(b)
  GDPR, and my legitimate interest in being able to honour licences if the payment provider fails,
  Art. 6(1)(f) GDPR. This list exists for exactly one reason: Polar is a young company, and if it
  went away, without this list every licence ever sold would be unverifiable and unreplaceable.
- **Where:** exported from Polar and kept locally on my own machines, encrypted at rest. It is not
  in any cloud service, not in this repository, and never published.
- **How long:** as long as the licence exists. The licence is **perpetual**, so this means
  **indefinitely** — I would rather say that plainly than invent a retention period I could not
  keep. If you ask me to delete your entry, I will, and the trade-off is that I can then no longer
  re-issue your key.
- **Recipients:** none. It is not shared, sold or transferred to anyone.

## 4. Support

If you open a **GitHub issue**, whatever you write there is public and is processed by GitHub under
its own terms. If you **email me**, I keep the correspondence as long as it is useful for support,
and no longer.

Email is deliberately a narrow door — a key that did not arrive, or a report containing private
data that should not go into a public issue. Everything else gets a short reply pointing at GitHub
Issues, so that the answer helps the next person too.

## 5. Your rights

You can ask me for access to the data I hold about you, and for its correction, erasure,
restriction, portability, or to object to the processing (Art. 15–21 GDPR). Write to
support@hochbichler.com — no form, no account needed. You can also complain to the Austrian data
protection authority, the [Datenschutzbehörde](https://www.dsb.gv.at/).

For data held by Polar as the seller, address Polar directly; I cannot delete records in their
system.

## 6. What is not here, on purpose

- **No analytics, no telemetry, no crash reporting, no usage counters** in the plugin. This is a
  store rule and a promise, and the plugin contains no such code. The one request to a server of
  mine is the trial ticket above, and it is the request that issues the trial — the server counting
  how often a vault asked is a side of that, disclosed above, not a separate measurement.
- **No account.** There is nothing to sign up for and nothing to log into.
- **Your handwriting and your transcripts go only where you send them, and never to me.** A page
  image leaves your device only to a cloud transcription backend you configured with your own key,
  or — if you switch on *Add the render to Zotero* — to your own Zotero Storage. Transcribed text
  leaves it only to that same backend, and — with Zotero write-back — into your own Zotero
  library, or a group library you switched on: margin notes as annotation comments, pages you
  added as notes; and — with *Push highlights to Readwise* — into your own Readwise library: the
  highlighted sentences, margin notes and pages you added, as text, each with a link back to its page that names your vault; and — with *Connect tasks to Todoist* — into your own Todoist account: the words of your open tasks, each with a link that names your vault, its folders and the note. The render carries its text layer, so the transcript goes along with it. See the
  README.

*Last updated: 2027-01-01.*
