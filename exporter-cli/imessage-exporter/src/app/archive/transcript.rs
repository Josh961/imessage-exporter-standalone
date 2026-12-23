/*!
 Parser for the `.ichat` transcripts Messages saves when it keeps history.

 A transcript is a property list written by `NSKeyedArchiver`: every object lives in one flat
 `$objects` array and refers to other objects by index. Files come from customers' disks, so
 nothing here may assume a field is present or has the expected type.
*/

use std::{
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use imessage_database::{
    plist::{Dictionary, Value},
    util::dates::MESSAGES_EPOCH_UNIX_SECS,
};

/// Placeholder Messages leaves in the text where an attachment belongs.
const ATTACHMENT_CHAR: char = '\u{FFFC}';
/// `Flags` bit set on messages sent by the account owner.
const FROM_ME: i64 = 4;
/// Latest plausible date, in seconds since the Messages epoch (the year 2318).
const MAX_SECONDS: f64 = 1e10;

/// One saved transcript: a conversation, or one day of it.
#[derive(Debug, PartialEq)]
pub(super) struct Transcript {
    pub service: String,
    /// Group chat identifier. `None` for a one-on-one conversation.
    pub room: Option<String>,
    /// Everyone in the conversation except the account owner.
    pub others: Vec<String>,
    pub messages: Vec<SavedMessage>,
}

#[derive(Debug, PartialEq)]
pub(super) struct SavedMessage {
    /// Matches `message.guid`. Missing from transcripts written by old versions of iChat.
    pub guid: Option<String>,
    /// Seconds since the Messages epoch.
    pub seconds: f64,
    /// `None` when the account owner sent the message.
    pub sender: Option<String>,
    /// Holds one [`ATTACHMENT_CHAR`] per entry in `files`, in the same order.
    pub text: String,
    pub files: Vec<SavedFile>,
}

#[derive(Debug, PartialEq)]
pub(super) struct SavedFile {
    /// Matches `attachment.guid` and the name of the folder that holds the file.
    pub guid: String,
    pub name: Option<String>,
}

impl Transcript {
    pub(super) fn from_file(path: &Path) -> Result<Self, String> {
        let value = Value::from_file(path).map_err(|why| why.to_string())?;
        Self::from_plist(&value).ok_or_else(|| "not a Messages transcript".to_string())
    }

    pub(super) fn from_plist(value: &Value) -> Option<Self> {
        let file = value.as_dictionary()?;
        let archive = KeyedArchive(file.get("$objects")?.as_array()?);
        let top = file.get("$top")?.as_dictionary()?;
        let root = archive.list(top.get("root")?)?;
        let metadata = top
            .get("metadata")
            .map(|value| archive.pairs(value))
            .unwrap_or_default();
        let metadata_text = |key: &str| {
            metadata
                .iter()
                .find(|(name, _)| *name == key)
                .and_then(|(_, value)| archive.text(value))
                .filter(|text| !text.is_empty())
        };

        let mut messages = None;
        let mut others: Vec<String> = Vec::new();
        for item in &root {
            let Some(entries) = archive.list(item) else {
                continue;
            };
            let entries: Vec<&Dictionary> = entries
                .into_iter()
                .filter_map(|entry| archive.object(entry)?.as_dictionary())
                .collect();
            if entries.iter().any(|entry| entry.contains_key("Time")) {
                messages = Some(entries);
            } else {
                for id in entries.iter().filter_map(|entry| archive.person(entry)) {
                    if !others.contains(&id) {
                        others.push(id);
                    }
                }
            }
        }

        Some(Self {
            service: metadata_text("Service")
                .or_else(|| archive.text(root.first()?))
                .filter(|service| !service.is_empty())
                .unwrap_or("iMessage")
                .to_string(),
            room: metadata_text("ChatRoom").map(ToString::to_string),
            others,
            messages: messages
                .unwrap_or_default()
                .into_iter()
                .filter_map(|message| archive.message(message))
                .collect(),
        })
    }
}

/// The `$objects` array of a keyed archive.
struct KeyedArchive<'a>(&'a [Value]);

impl<'a> KeyedArchive<'a> {
    /// Follow a reference to the object it names. Object 0 stands for `nil`.
    fn object(&self, value: &'a Value) -> Option<&'a Value> {
        match value {
            Value::Uid(uid) if uid.get() == 0 => None,
            Value::Uid(uid) => self.0.get(usize::try_from(uid.get()).ok()?),
            other => Some(other),
        }
    }

    /// Read a string, unwrapping `NSMutableString` and `NSAttributedString`.
    fn text(&self, value: &'a Value) -> Option<&'a str> {
        let mut value = self.object(value)?;
        // An attributed string holds a mutable string, which holds the text. The bound keeps a
        // damaged file that refers to itself from looping.
        for _ in 0..4 {
            match value {
                Value::String(text) => return Some(text),
                Value::Dictionary(object) => {
                    let inner = object.get("NS.string").or_else(|| object.get("NSString"))?;
                    value = self.object(inner)?;
                }
                _ => return None,
            }
        }
        None
    }

    fn list(&self, value: &'a Value) -> Option<Vec<&'a Value>> {
        let items = self.object(value)?.as_dictionary()?.get("NS.objects")?;
        Some(items.as_array()?.iter().collect())
    }

    fn pairs(&self, value: &'a Value) -> Vec<(&'a str, &'a Value)> {
        let Some(object) = self.object(value).and_then(Value::as_dictionary) else {
            return Vec::new();
        };
        let part = |key| object.get(key).and_then(Value::as_array);
        let (Some(keys), Some(values)) = (part("NS.keys"), part("NS.objects")) else {
            return Vec::new();
        };
        keys.iter()
            .zip(values)
            .filter_map(|(key, value)| Some((self.text(key)?, value)))
            .collect()
    }

    /// Read the phone number or email address of a `Presentity`.
    fn person(&self, person: &'a Dictionary) -> Option<String> {
        let id = self.text(person.get("ID")?)?.trim();
        // Addresses may carry a type, as in `e:name@example.com`.
        let id = ["a:", "e:", "p:", "E:", "P:"]
            .iter()
            .find_map(|prefix| id.strip_prefix(prefix))
            .unwrap_or(id);
        (!id.is_empty()).then(|| id.to_string())
    }

    fn seconds(&self, value: &'a Value) -> Option<f64> {
        let value = self.object(value)?;
        let seconds = match value {
            Value::Date(date) => {
                let unix = SystemTime::from(*date).duration_since(UNIX_EPOCH).ok()?;
                #[allow(clippy::cast_precision_loss)]
                let epoch = MESSAGES_EPOCH_UNIX_SECS as f64;
                unix.as_secs_f64() - epoch
            }
            _ => value.as_dictionary()?.get("NS.time")?.as_real()?,
        };
        (0.0..MAX_SECONDS).contains(&seconds).then_some(seconds)
    }

    /// Read an `InstantMessage`. Notices such as "Kim left the conversation" have no sender, and
    /// some entries have no content; neither is a message anyone wrote.
    fn message(&self, message: &'a Dictionary) -> Option<SavedMessage> {
        let seconds = self.seconds(message.get("Time")?)?;
        let from_me = message
            .get("Flags")
            .and_then(Value::as_signed_integer)
            .is_some_and(|flags| flags & FROM_ME != 0);
        let sender = if from_me {
            None
        } else {
            Some(self.person(self.object(message.get("Sender")?)?.as_dictionary()?)?)
        };

        let body = message.get("MessageText")?;
        let files = self.files(body);
        let mut text = self.text(body).unwrap_or_default().to_string();
        let placeholders = text.matches(ATTACHMENT_CHAR).count();
        text.extend((placeholders..files.len()).map(|_| ATTACHMENT_CHAR));
        if text.trim().is_empty() {
            return None;
        }

        Some(SavedMessage {
            guid: message
                .get("GUID")
                .and_then(|guid| self.text(guid))
                .filter(|guid| !guid.is_empty())
                .map(ToString::to_string),
            seconds,
            sender,
            text,
            files,
        })
    }

    /// List the files in an attributed string, in the order they appear.
    fn files(&self, body: &'a Value) -> Vec<SavedFile> {
        let Some(attributes) = self
            .object(body)
            .and_then(Value::as_dictionary)
            .and_then(|body| body.get("NSAttributes"))
        else {
            return Vec::new();
        };
        // Text in a single style stores its attributes directly rather than in a list.
        let is_single = self
            .object(attributes)
            .and_then(Value::as_dictionary)
            .is_some_and(|object| object.contains_key("NS.keys"));
        let runs = if is_single {
            vec![attributes]
        } else {
            self.list(attributes).unwrap_or_default()
        };

        let mut files: Vec<SavedFile> = Vec::new();
        for run in runs {
            let pairs = self.pairs(run);
            let find = |key: &str| {
                pairs
                    .iter()
                    .find(|(name, _)| *name == key)
                    .and_then(|(_, value)| self.text(value))
            };
            if let Some(guid) = find("__kIMFileTransferGUIDAttributeName")
                && !files.iter().any(|file| file.guid == guid)
            {
                files.push(SavedFile {
                    guid: guid.to_string(),
                    name: find("__kIMFilenameAttributeName").map(ToString::to_string),
                });
            }
        }
        files
    }
}

/// Builds transcripts the way Messages writes them.
#[cfg(test)]
pub(super) mod fixture {
    use super::{ATTACHMENT_CHAR, FROM_ME, Path, Value};
    use imessage_database::plist::{Dictionary, Uid};

    #[derive(Clone)]
    pub struct Message<'a> {
        pub guid: Option<&'a str>,
        pub seconds: f64,
        /// `None` when sent by the account owner.
        pub sender: Option<&'a str>,
        pub text: &'a str,
        /// GUID and name of each attached file.
        pub files: &'a [(&'a str, &'a str)],
    }

    pub fn message<'a>(
        guid: &'a str,
        seconds: f64,
        sender: Option<&'a str>,
        text: &'a str,
    ) -> Message<'a> {
        Message {
            guid: Some(guid),
            seconds,
            sender,
            text,
            files: &[],
        }
    }

    struct Builder(Vec<Value>);

    impl Builder {
        fn add(&mut self, value: impl Into<Value>) -> Value {
            self.0.push(value.into());
            Value::Uid(Uid::new(self.0.len() as u64 - 1))
        }

        fn object(&mut self, fields: Vec<(&str, Value)>) -> Value {
            let fields = fields.into_iter().map(|(k, v)| (k.to_string(), v));
            self.add(Value::Dictionary(fields.collect::<Dictionary>()))
        }

        fn list(&mut self, items: Vec<Value>) -> Value {
            self.object(vec![("NS.objects", Value::Array(items))])
        }

        fn map(&mut self, pairs: Vec<(&str, Value)>) -> Value {
            let (keys, values): (Vec<_>, Vec<_>) = pairs.into_iter().unzip();
            let keys = keys.into_iter().map(|key| self.add(key)).collect();
            self.object(vec![
                ("NS.keys", Value::Array(keys)),
                ("NS.objects", Value::Array(values)),
            ])
        }

        fn person(&mut self, id: &str) -> Value {
            let id = self.add(id);
            self.object(vec![("ID", id)])
        }
    }

    pub fn transcript(service: &str, room: &str, others: &[&str], messages: &[Message]) -> Value {
        let mut b = Builder(vec![Value::from("$null")]);
        let nil = Value::Uid(Uid::new(0));

        let mut saved = Vec::new();
        for message in messages {
            let sender = b.person(message.sender.unwrap_or("a:me@example.com"));
            let time = b.object(vec![("NS.time", Value::Real(message.seconds))]);
            let text = b.add(message.text);
            let text = b.object(vec![("NS.string", text)]);
            let style = b.add("Helvetica 12");
            let plain = b.map(vec![("NSFont", style.clone())]);
            let attributes = if message.files.is_empty() {
                plain
            } else {
                let mut runs = vec![plain];
                for (guid, name) in message.files {
                    let guid = b.add(*guid);
                    let name = b.add(*name);
                    runs.push(b.map(vec![
                        ("NSFont", style.clone()),
                        ("__kIMFileTransferGUIDAttributeName", guid),
                        ("__kIMFilenameAttributeName", name),
                    ]));
                }
                b.list(runs)
            };
            let body = b.object(vec![("NSString", text), ("NSAttributes", attributes)]);
            let guid = message.guid.map_or(nil.clone(), |guid| b.add(guid));
            let flags = 1 | if message.sender.is_none() { FROM_ME } else { 0 };
            saved.push(b.object(vec![
                ("Sender", sender),
                ("Time", time),
                ("Flags", Value::from(flags)),
                ("MessageText", body),
                ("GUID", guid),
            ]));
        }

        let messages = b.list(saved);
        let people = others.iter().map(|id| b.person(id)).collect();
        let people = b.list(people);
        let service = b.add(service);
        let room = b.add(room);
        let empty = b.add("");
        let root = b.list(vec![
            service.clone(),
            empty.clone(),
            messages,
            people,
            empty,
            Value::from(2),
        ]);
        let metadata = b.map(vec![("Service", service), ("ChatRoom", room)]);

        let top = [("root", root), ("metadata", metadata)];
        let top = top.into_iter().map(|(k, v)| (k.to_string(), v));
        let file = [
            ("$archiver", Value::from("NSKeyedArchiver")),
            ("$top", Value::Dictionary(top.collect())),
            ("$objects", Value::Array(b.0)),
        ];
        Value::Dictionary(file.into_iter().map(|(k, v)| (k.to_string(), v)).collect())
    }

    pub fn write(path: &Path, transcript: &Value) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        transcript.to_file_binary(path).unwrap();
    }

    /// Text holding one placeholder per file.
    pub fn placeholders(count: usize) -> String {
        std::iter::repeat_n(ATTACHMENT_CHAR, count).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::{
        KeyedArchive, SavedFile, Transcript, Value,
        fixture::{Message, message, placeholders, transcript},
    };
    use imessage_database::plist::{Dictionary, Uid};

    const KIM: &str = "+15555550100";

    #[test]
    fn reads_a_one_on_one_conversation() {
        let plist = transcript(
            "iMessage",
            "",
            &[KIM],
            &[
                message("A", 500_000_000.5, Some(KIM), "Hello"),
                message("B", 500_000_060.0, None, "Hi 👋"),
            ],
        );
        let actual = Transcript::from_plist(&plist).unwrap();

        assert_eq!(actual.service, "iMessage");
        assert_eq!(actual.room, None);
        assert_eq!(actual.others, [KIM]);
        assert_eq!(actual.messages.len(), 2);
        assert_eq!(actual.messages[0].guid.as_deref(), Some("A"));
        assert_eq!(actual.messages[0].seconds, 500_000_000.5);
        assert_eq!(actual.messages[0].sender.as_deref(), Some(KIM));
        assert_eq!(actual.messages[0].text, "Hello");
        assert_eq!(actual.messages[1].sender, None);
        assert_eq!(actual.messages[1].text, "Hi 👋");
    }

    #[test]
    fn reads_a_group_conversation() {
        let plist = transcript(
            "SMS",
            "chat123",
            &[KIM, "e:sam@example.com"],
            &[message("A", 5.0, Some("e:sam@example.com"), "Hello")],
        );
        let actual = Transcript::from_plist(&plist).unwrap();

        assert_eq!(actual.service, "SMS");
        assert_eq!(actual.room.as_deref(), Some("chat123"));
        assert_eq!(actual.others, [KIM, "sam@example.com"]);
        assert_eq!(
            actual.messages[0].sender.as_deref(),
            Some("sam@example.com")
        );
    }

    #[test]
    fn reads_files_in_order() {
        let text = format!("Look {} wow", placeholders(2));
        let mut with_files = message("A", 5.0, Some(KIM), &text);
        with_files.files = &[("F1", "one.jpeg"), ("F2", "two.png")];
        let plist = transcript("iMessage", "", &[KIM], &[with_files]);
        let actual = Transcript::from_plist(&plist).unwrap();

        let file = |guid: &str, name: &str| SavedFile {
            guid: guid.to_string(),
            name: Some(name.to_string()),
        };
        assert_eq!(
            actual.messages[0].files,
            [file("F1", "one.jpeg"), file("F2", "two.png")]
        );
        assert_eq!(actual.messages[0].text, text);
    }

    #[test]
    fn adds_placeholders_the_text_is_missing() {
        let mut with_file = message("A", 5.0, Some(KIM), "Look");
        with_file.files = &[("F1", "one.jpeg")];
        let plist = transcript("iMessage", "", &[KIM], &[with_file]);
        let actual = Transcript::from_plist(&plist).unwrap();

        assert_eq!(actual.messages[0].text, format!("Look{}", placeholders(1)));
    }

    #[test]
    fn skips_entries_that_are_not_messages() {
        let plist = transcript(
            "iMessage",
            "",
            &[KIM],
            &[
                message("empty", 5.0, Some(KIM), " \n"),
                message("no sender", 5.0, Some(""), "Kim went offline"),
                message("bad date", f64::NAN, Some(KIM), "Hello"),
                message("far date", 1e300, Some(KIM), "Hello"),
                message("good", 5.0, Some(KIM), "Hello"),
            ],
        );
        let actual = Transcript::from_plist(&plist).unwrap();

        assert_eq!(actual.messages.len(), 1);
        assert_eq!(actual.messages[0].guid.as_deref(), Some("good"));
    }

    #[test]
    fn keeps_messages_without_a_guid() {
        let old = Message {
            guid: None,
            ..message("", 5.0, Some(KIM), "Hello")
        };
        let plist = transcript("AIM", "", &[KIM], &[old]);
        let actual = Transcript::from_plist(&plist).unwrap();

        assert_eq!(actual.messages[0].guid, None);
    }

    #[test]
    fn rejects_other_property_lists() {
        assert_eq!(Transcript::from_plist(&Value::from("hello")), None);
        assert_eq!(
            Transcript::from_plist(&Value::Dictionary(Dictionary::new())),
            None
        );
    }

    #[test]
    fn survives_damaged_files() {
        // Release builds abort on a panic, so one bad file would end the whole export.
        let mut photo = message("A", 5.0, Some(KIM), "Look");
        photo.files = &[("F1", "one.jpeg")];
        let mut intact = Vec::new();
        transcript("iMessage", "chat1", &[KIM], &[photo])
            .to_writer_binary(&mut intact)
            .unwrap();

        // A fixed xorshift sequence keeps failures repeatable.
        let mut state = 0x2545_f491_4f6c_dd1d_u64;
        let mut random = |limit: usize| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            usize::try_from(state % limit as u64).unwrap()
        };
        let rounds = std::env::var("DAMAGE_ROUNDS").map_or(5_000, |n| n.parse().unwrap());
        for _ in 0..rounds {
            let mut bytes = intact.clone();
            for _ in 0..=random(4) {
                let index = random(bytes.len());
                bytes[index] = u8::try_from(random(256)).unwrap();
            }
            if random(4) == 0 {
                bytes.truncate(random(bytes.len()));
            }
            if let Ok(value) = Value::from_reader(std::io::Cursor::new(bytes)) {
                let _ = Transcript::from_plist(&value);
            }
        }
    }

    #[test]
    fn survives_references_that_loop_or_lead_nowhere() {
        let mut itself = Dictionary::new();
        itself.insert("NS.string".to_string(), Value::Uid(Uid::new(1)));
        let objects = [Value::from("$null"), Value::Dictionary(itself)];
        let archive = KeyedArchive(&objects);

        assert_eq!(archive.text(&Value::Uid(Uid::new(0))), None);
        assert_eq!(archive.text(&Value::Uid(Uid::new(1))), None);
        assert_eq!(archive.text(&Value::Uid(Uid::new(99))), None);
        assert_eq!(archive.text(&Value::Uid(Uid::new(u64::MAX))), None);
    }
}
