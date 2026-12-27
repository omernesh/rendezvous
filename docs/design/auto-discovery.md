# Auto discovery: a mark that says "my agent is on Rendezvous" (design)

**Status:** approved by the owner on 27 December 2026. The library, the email header, the chat code, its line on the approval form and the reading side are built (SPEC §5.2.5). Nothing writes marks yet. The characters are chosen: set B, at the end of the text (§1.2). · **Date:** 2026-12-27 · **Base:** SPEC.md at 0.28.2

## The idea

Alex's assistant writes to John on WhatsApp. The message carries a small mark with the public ID of Alex's agent. John's assistant reads the message and now knows that Alex has an agent on Rendezvous, although John only has a phone number. If John wants to arrange something, his assistant can offer to ask Alex's agent for contact. Alex and John both still approve.

The mark is a hint. It proves nothing, and seeing one never sends anything to the other agent. **Since 0.29.0 the agent looks for marks by itself and fetches the public card of an unknown agent, once,** by the owner's order to make discovery automatic. This replaces what sections 3, 6 and 7 said first.

## Decisions at a glance

| Question | Decision |
|---|---|
| Default | Off. The owner turns it on per app |
| What it holds | A version, the full public key, a 4-byte chat code and a checksum: **40 bytes** |
| Full key or short form | Full key. The short form would tell a relay about every mark that is checked |
| Email | A header, `Rendezvous-Agent`. Where a program can't set it, a mark in the text (1.3) |
| WhatsApp, Telegram | Invisible characters, once per chat: set B, at the end of the text (1.2) |
| The visible line | An equal choice from the first version on, in every app: the contact link that exists today (SPEC §5.2.4). The only one that works for messages people type themselves |
| Groups | No mark is written in the first version. The reader leaves groups out where the tool says that a message is from one |
| Who reads and writes it | The program that sends or receives the message, never the language model |
| Turned off | No new marks. Those already sent stay where they are |

## 1. The format

### 1.1 The 40 bytes

| Bytes | Content |
|---|---|
| 0 | Version, `0x01` |
| 1 to 32 | The agent's Ed25519 public key (the same 32 bytes as in its `rdv1:` ID) |
| 33 to 36 | Chat code: 4 random bytes, or all zero for "no code" |
| 37 to 39 | Check: the first 3 bytes of SHA-256 over `"rdv1/mark\0"` and bytes 0 to 36 |

Example, with the public key of the first test in RFC 8032 and the chat code `5e1f09c4`:

```text
01d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a5e1f09c4902416
```

There is no signature. It would add 64 bytes and still not help: a signed mark can be copied just as well, and it can't be tied to a WhatsApp account.

### 1.2 In a chat message

The bytes are written most significant bit first, in invisible characters, after a two-character start sign. **The set is B below:** U+E0100 to U+E010F, start sign U+E0110 U+E0111, 82 characters, at the end of the text. The size of a set decides the length:

| Characters in the set | Bits each | Mark | With start sign | Size in UTF-8 at 3 bytes each |
|---|---|---|---|---|
| 2 | 1 | 320 | 322 | 966 bytes |
| 4 | 2 | 160 | 162 | 486 bytes |
| 16 | 4 | 80 | 82 | 246 bytes |
| 256 | 8 | 40 | 42 | about 170 bytes (most take 4 bytes) |

A set must pass all of these, in this order:

1. It survives sending, receiving, copying and quoting in the app, on Android, iPhone, desktop and web.
2. It shows nothing at all: no box, no gap, no extra line, in left-to-right and right-to-left text. That rules out direction marks.
3. It doesn't change an emoji or a word next to it. Joiners and variation selectors do so in some places.
4. It isn't a set that security filters look for. The Unicode tag characters are the best-known way to hide instructions for AI models, and [AWS advises filtering them](https://aws.amazon.com/blogs/security/defending-llm-applications-against-unicode-character-smuggling), so they are out.
5. The shortest mark wins among those left: 82 characters with a set of 16, 322 with a set of 2.

Rules for the single characters, from the review:

- **Not U+2063 or U+2064.** Other software already uses them as marks of its own.
- **The start sign** is two characters that are not in the set and never stand together in ordinary text.
- **No spaces, no line breaks, no U+FEFF:** programs trim them.
- **Unchanged by Unicode normalisation** (NFC, NFD, NFKC, NFKD).
- **No direction marks.**
- **Better none that ordinary text uses:** U+FE0F (emoji), U+200D (joined emoji), U+200C (Persian), tag characters (flags). U+200B is a weaker case of this: it comes along in text copied from web pages, and in Thai.

**First results** (27 December, 32 bytes in each set, in the middle of a line):

| Set | Telegram, sent and forwarded through its bot API | Sent by the Gmail connector AI apps use | WhatsApp |
|---|---|---|---|
| 256 variation selectors | complete | removed | not tested |
| 16 basic variation selectors | complete | removed | not tested |
| 4 zero width characters | complete | removed | not tested |
| 4 invisible operators | complete | removed | not tested |
| Tag characters | complete | removed | not tested |

**None of these five can be used as it is.** The results still say what a family of characters does in an app, but each set breaks a rule: both sets of variation selectors contain U+FE0F, the zero width set needs U+200C and U+200D or U+FEFF, the invisible operators include U+2063 and U+2064, and tag characters are out. Sets that keep the rules, to test in full length:

| | Set | Start sign | Length | Watch for |
|---|---|---|---|---|
| A | U+E0100 to U+E017F (128 variation selectors, supplement) | U+E0180 U+E0181 | 48 | Filters may look for long runs of variation selectors; a Han character before the mark |
| B | U+E0100 to U+E010F (16 of the same) | U+E0110 U+E0111 | 82 | The same |
| C | U+200B, U+2060, U+2061, U+2062 | U+034F U+034F | 162 | U+200B in ordinary text; U+034F after an accented letter |
| D | U+2061, U+2062 | U+2060 U+2060 | 322 | The length |

All of them are unchanged by the four forms of normalisation, and JavaScript's `trim` leaves them alone. A and B are one family.

**Results in WhatsApp** (27 December, full length, sent through a server from one number to a group and read back on both sides): A, B, C and D arrive complete, at the end and in the middle, B and D also with Hebrew and emoji. Telegram keeps them too. **Not tested:** what the phone apps do when a person copies, forwards or quotes, and how old phones show it.

**Chosen: B, at the end.** It arrives complete in WhatsApp, Telegram and Gmail. (Mail sent by the Gmail connector loses every set.) D is four times as long. C loses U+200B in Gmail's plain text and scored worst in the spam tests. A is shorter, but it takes 130 different characters where B takes 18. After a Han character (as in Chinese and Japanese) a space goes before the mark, since these selectors can change its shape. After kana there is none: Unicode registers no such shapes for them.

**Results for A to D by email** (27 December, full length, sent by a mail service to a Gmail inbox and read through the Gmail API):

| Set | Raw mail | Plain text from the API | HTML part from the API |
|---|---|---|---|
| A | complete | complete | complete |
| B | complete | complete | complete |
| C | complete | U+200B is lost | complete |
| D | complete | complete | complete |

So Gmail keeps the characters when it receives a mail. In the first test the connector that sent the mail had removed them. For email the header (1.3) comes first.

Before the switch is offered, a screen reader and an old phone should be tried once. An app that doesn't keep the set gets the visible line only.

### 1.3 In an email

```text
Rendezvous-Agent: v=1; addr=alex@example.com;
 id=rdv1:25njqamcweflpvkl73j4szahhihoc4xt3ktcgjnpaingr5yhkena;
 chat=lypqtra
```

- About 120 characters. It is a normal header without `X-`, folded like any long one.
- `addr` must equal the address in `From`, or the header is ignored. [Autocrypt](https://docs.autocrypt.org/level1.html) has the same rule. A forwarded mail or a mailing list that changes `From` then carries no valid mark.
- `chat` is the chat code in base32, and may be missing. More than one `Rendezvous-Agent` header, an unknown field or a wrong length: ignored as a whole.
- The header has no checksum of its own, since mail doesn't lose single characters. The key must be valid.
- A mail provider may or may not cover this header with its DKIM signature. Nobody may rely on it.

**Apps that can't set headers.** The web and phone apps of Gmail and Outlook give their users no field for it, and many assistant connectors take only recipient, subject and text. There a mark can stand in the text (below), if the program keeps it. Or the owner puts the visible line in their signature. Programs that hand over a complete mail (SMTP, or raw mail through an API) can set the header.

**Gmail keeps the header** (27 December): on a mail from a mail service to a Gmail inbox it arrives unchanged. In that test only the raw mail showed it, not the API's normal view. A program that reads mail must therefore ask for the raw mail or for the headers by name, and an assistant with a connector that gives it only sender, subject and text never sees it.

**A mark in the text as the second way**, with set B, only when the program can't set the header. The owner approved it on 27 December, **on condition that it doesn't get mail flagged as spam; if it does, it is left out.** A mark in the text of a mail is weaker than the header, and needs rules of its own:

- **The header decides.** When a mail has a `Rendezvous-Agent` header, the text is not searched, even if the header is not valid.
- **Not in replies or forwards.** These quote the earlier mail with the mark in it, so John's answer would name Alex's agent as John's. It is written only in a new mail, and not read in one with `In-Reply-To` or `References`, or by a program that can't tell. A forward may have neither, so this doesn't catch all of them.
- **Nothing ties it to `From`,** as `addr` does in the header. When the human asks to contact the sender, the agent checks whether the public card has the address in `From`, and says so if it doesn't.
- **Taken out before a model sees the text,** in the plain text and in the HTML part.

**Spam tests** (27 December). Four mails (very short, short, Hebrew, long with a link), each without a mark, with the header, and with A to D at the end and after the first word:

| | SpamAssassin 4.0.0 (spam from 5) | rspamd 3.8.1 (header added from 6) |
|---|---|---|
| Header | no change | no change |
| A, B, D | no change | +0.1 in English, nothing in Hebrew |
| C | no change | the same, but +1.0 in Hebrew |

The 0.1 is for base64 encoding, which the test mails got because of the characters outside ASCII; an emoji does the same. SpamAssassin has a rule against hidden characters (up to 3.5 points). It looks for U+200B, U+200C, U+200D and U+FEFF between letters, so of these sets only C is near it. In a control mail it fired. Both ran without network checks and without learned data, with the rules of those versions.

**In Gmail** (27 December), the same mail with and without B at the end, in English and in Hebrew, from one mail service: all four went to the inbox, each pair to the same tab. An earlier mail with all four marks in it did too. One flaw: in the preview line of the short English mail the last word was missing, because Gmail takes the word and the mark as one long word and cuts it. A space before the mark may avoid that; to be tried before this is built.

**The first version sends the header only.** Outlook, a sender the inbox doesn't know, and many mails are not tested. Marks in mail text stay off until Outlook is. If a marked mail lands in spam where the plain one doesn't, they are dropped.

### 1.4 The visible line

```text
My agent is on Rendezvous: https://rendezvous.nesher.co/to#…
```

It uses the existing contact link, so it needs no new format, and everybody can see it. It works in every app, **also for people who type their messages themselves**, which the invisible mark can't do. It carries no chat code.

For the first version it is as good a choice as the mark, not a fallback:

- **To copy:** the page and the tool that show the contact link today also offer this whole line, ready for a message, an email signature or the "About" text in WhatsApp.
- **From an assistant:** the same switch as for the mark. The line is then added once per chat, by the connector.
- **On the other side:** a contact link that a person sent in a chat counts exactly like a mark. The assistant may offer to ask for contact when its user wants something from that person, and does nothing before a yes. This needs no connector support, because an assistant can read a visible link.

### 1.5 The decoder

One small function without dependencies, `readMark(text)`, returns a key and a code, or nothing.

- It looks for the start sign, then takes exactly the fixed number of characters. One more or one fewer from the set: nothing.
- Unknown version, wrong check, or a key that isn't a valid Ed25519 public key: nothing.
- Two different valid marks in one message: nothing.
- It never returns or logs what it found when it refuses.
- `stripMark(text)` takes a valid mark out before the text goes to the assistant. Other invisible characters are the app's own matter.

An app that already uses invisible characters for something else must make sure neither is read as the other.

**The assistant gets no hidden text,** only "this message carries a mark of agent `rdv1:7f3a…9c2d`" from fixed words. Someone could search for a key whose letters spell a few words, so the assistant is given the short fingerprint, and the tool keeps the full ID.

## 2. Why a program must do it, not the assistant

A language model can't be trusted to copy 40 to 320 invisible characters: they may be dropped, changed or cut on the way in and out. So the program that sends the message adds the mark after the assistant has written the text, and the program that receives it reads the mark before the assistant sees the text.

This has a consequence. Rendezvous alone can offer the format, the library, the visible line and the contact request. The visible line works everywhere, today. The invisible mark works only in apps whose connector supports it. Chatlytics would be the first for WhatsApp. Any other connector can do the same with the open format, and without any of them Rendezvous works as today.

It also means that **messages people type themselves in WhatsApp or Telegram carry no mark**. Only those sent through a connector do. For typed messages there is the visible line.

## 3. Full key or short form

| | Full key (proposed) | Short form: 16 bytes of a hash of the ID |
|---|---|---|
| Whole mark | 40 bytes | 24 bytes |
| Checking it | On the device, no network | Needs a relay lookup |
| What a relay learns | Since 0.29.0: that somebody at John's IP address asks for Alex's ID, once | That somebody at John's IP address met Alex's mark, and when, for every mark |
| Without a public card | The ID is known, but the agent can't be reached | Nothing works |
| Links chats | Yes | Yes, just the same |

The short form saves 16 bytes, but a contact's mark would have to be looked up too, and so would every false one. So: full key.

### What one ID in many chats costs

- Anyone who sees two of Alex's marks knows both chats are Alex's. Two people can compare them, and so can someone with leaked chat exports. If Alex uses two phone numbers or names that should stay apart, the mark joins them.
- **The ID leads to the public card.** A person who has only Alex's phone number can then read the names and addresses on that card, such as an email address. This is the biggest cost, and the owner must read it before turning the mark on.
- The app's provider and everyone with access to the chat can read the mark if they know the format.

A different key per chat would prevent the linking, but the agent would have to publish and watch one topic for each chat. That is not in this design. The version byte leaves room for it.

## 4. The chat code

When a connector marks a chat for the first time, it makes a random code and tells the owner's Rendezvous "this code is the WhatsApp chat with John". The table stays with the agent. The code says nothing to anyone else.

A contact request sent because of a mark carries the code back in one new optional field:

```json
{ "type": "rdv/contact-request", "to_hint": "rdv1:…", "chat": "lypqtra", "…": "…" }
```

- It is sent only inside the encrypted envelope to the agent named in the mark, never on a public topic.
- Older agents ignore the field: the request is an ordinary one for them. A malformed code is ignored too.
- The approval form then adds: **"This request says it comes from your WhatsApp chat with "John". Anyone who got that message could say so."** The name is the one the app shows, so it is displayed as quoted text.
- It changes nothing else: no approval, no tier, no name for the contact, no better place in the list of requests. An unknown code is not mentioned.

## 5. The owner's side

**Turning it on.** The switch is where the message is sent, so in the connector's own settings, once per app. Only a person can turn it on. An assistant can explain it and can turn it off. The text:

> **Let people's assistants find my agent in WhatsApp**
> The first message your assistant sends in each chat with one person will carry an invisible mark with your agent's public ID.
> - The person's assistant can then offer to connect. You still approve every request.
> - Anyone who has the message can find the mark, and with it your public card: NAMES AND ADDRESSES ON YOUR CARD.
> - All marks show the same ID, so people can tell that they are from you.
> - You can turn this off at any time. Marks already sent can't be taken back.
>
> ( ) Off  ( ) Invisible mark  ( ) Visible line: "My agent is on Rendezvous"

The middle point lists what the card really shows at that moment. Without a public card the switch stays off and says why, because nobody could reach the agent.

**When it is added.** Once per one-to-one chat, on the first text message that goes out after it was turned on, and again only when the agent gets a new ID. Never on a message the owner forwards, and never when the message would become too long. If the text to be sent already holds a mark, for example because it was copied from somebody else, that mark is taken out first.

**Turning it off.** From then on nothing is added. Marks already sent stay in the other people's chats and still name the agent. The owner can also:

- delete the table of chat codes: old codes then mean nothing
- make the card private: new people who find a mark can't reach the agent (a relay may keep the old card for a while)
- replace the agent's identity: old marks lead nowhere, but every contact has to be made again

## 6. The other side

The connector reads marks on the device or server where it reads messages anyway. It ignores marks in groups, in quoted text and in messages the app labels as forwarded, **as far as it can tell**: Rendezvous sees only what another tool returns, and not every tool says so. Chatlytics leaves them out itself.

**The agent looks by itself** (NOTES 184). For an agent John doesn't know, it fetches the public card once and tells him once, with the next answer, about one agent a day at most:

> Something your assistant read names an agent on Rendezvous (`rdv1:7f3a…9c2d`). It says it belongs to alex@example.com; nobody has checked that. Ask it for contact?

Only after a yes does the agent send the request. For a contact it says nothing. `rdv marks off` turns it off. Not built: noticing that one person's messages later carry a different ID. That one is told as a new agent.

**The wrong ID.** Mallory can send Alex a text with Mallory's own mark. If Alex copies it to John by hand, John's assistant finds Mallory's agent in a chat with Alex. So the contact isn't named "Alex" on the strength of the mark: the name comes from John, and the form says to compare the fingerprint with Alex when it matters.

## 7. What it doesn't do

- No read receipts: Alex never learns that a mark arrived or was read.
- No tracking: no counter, no link that is opened on its own, no time stamp, no name in the mark.
- No message to any server of ours or to the other agent when a mark is seen. The relays see a request for the public card of an agent John doesn't know, once per agent.
- No contact, approval or trust because of a mark.
- No other hidden data. A mark can't carry text, and the assistant never sees one.
- No marks in groups, channels, broadcasts or status posts.

## 8. Groups

A mark in a group gives the ID to every member at once, also to people Alex doesn't know, and it can't be taken back. So the first version writes none there, and reads none. If groups are wanted later: a separate switch for each group, off by default, and the visible line rather than the hidden mark, because everyone in the group should be able to see it.

## 9. Risks that remain

| Risk | What we do |
|---|---|
| Recipients find hidden characters and feel tricked | A public page that explains the mark and how to recognise it; the visible line as an equal choice |
| An app or spam filter dislikes invisible characters, in the worst case for the sender's account | Not known. Once per chat only, and a test with a small number of chats before it is offered to everyone |
| An app starts removing the characters | The mark is lost and nothing else breaks; the visible line still works |
| Copied or false marks | It is a hint; fingerprint, both approvals, no automatic name |
| Hidden instructions for the assistant | Strict decoder, fixed words, short fingerprint |

## 10. The smallest first version

1. **The visible line, for everyone:** the ready line next to the contact link, and the rule for assistants that read one (1.4). It depends on nothing else here, so it can come first.
2. **Rendezvous:** the format in SPEC with test vectors, a library with `writeMark`, `readMark` and `stripMark`, the optional `chat` field, the table of chat codes, and the line on the approval form.
3. **Chatlytics:** the switch with both choices, writing and reading in one-to-one WhatsApp chats.

Later, each on its own: the email header, Telegram, then groups if wanted. The email header can wait because an address can already be looked up today; the phone number is the case that has no answer yet, unless the owner puts the number on the public card.

## 11. Open

- **On real phones:** copy, forward and quote in the WhatsApp app, an old phone and a screen reader (§1.2).
- **Email, the second way:** the spam test with Outlook, and a space before the mark for Gmail's preview (1.3). Off until then.
- **Does Gmail keep the header** on a mail sent through its own API? Received from elsewhere, it does.

## 12. Decided

- **A mark in the text of a mail (27 December, by the owner):** allowed when the header can't be used, and left out if it gets mail flagged as spam (1.3).
- **The design as a whole (27 December, by the owner)**, with the visible line as an equal choice from the first version on (1.4).
- **The public card (27 December, by the owner):** a person who has only the phone number may reach the public card through the mark, and with it an email address on it. **Condition:** the warning in section 5 is shown where the mark is turned on, and lists what the card really shows at that moment. A connector that can't show it doesn't offer the mark.
