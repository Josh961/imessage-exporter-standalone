use std::{
    fs::{create_dir_all, read, write},
    path::{Path, PathBuf},
};

use imessage_database::{
    plist::Value,
    rusqlite::Connection,
    util::{dates::TIMESTAMP_FACTOR, platform::Platform},
};

use super::{
    FIRST_ADDED_CHAT, merge_transcripts, mime_type, normalize_address,
    transcript::fixture::{Message, message, placeholders, transcript, write as save},
};
use crate::app::{
    data_source::DataSource, export_type::ExportType, options::Options, test_dir::unique_test_dir,
};

const KIM: &str = "+15555550100";
const SAM: &str = "sam@example.com";

/// The tables as macOS Sierra wrote them, with one conversation. Dates are in seconds.
const OLD_DATABASE: &str = "
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, text TEXT, handle_id INTEGER DEFAULT 0, service TEXT, date INTEGER, is_from_me INTEGER DEFAULT 0, cache_has_attachments INTEGER DEFAULT 0);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, style INTEGER, chat_identifier TEXT, service_name TEXT, display_name TEXT);
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE, id TEXT NOT NULL, service TEXT NOT NULL, UNIQUE (id, service));
    CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, filename TEXT, mime_type TEXT, transfer_name TEXT, total_bytes INTEGER DEFAULT 0);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER, UNIQUE(chat_id, handle_id));
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, PRIMARY KEY (chat_id, message_id));
    CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER, UNIQUE(message_id, attachment_id));
    CREATE TRIGGER needs_messages AFTER INSERT ON message BEGIN SELECT only_in_messages(new.ROWID); END;
    INSERT INTO handle (id, service) VALUES ('+15555550100', 'SMS'), ('+15555550100', 'iMessage');
    INSERT INTO chat (guid, style, chat_identifier, service_name) VALUES ('SMS;-;+15555550100', 45, '+15555550100', 'SMS'), ('iMessage;-;+15555550100', 45, '+15555550100', 'iMessage');
    INSERT INTO chat_handle_join VALUES (1, 1), (2, 2);
";

/// A Messages folder holding the old database and the given transcripts.
struct Folder(PathBuf);

impl Folder {
    fn new(transcripts: &[Value]) -> Self {
        let folder = Self(unique_test_dir("archive"));
        let db = Connection::open(folder.db()).unwrap();
        db.execute_batch(OLD_DATABASE).unwrap();
        // The trigger cannot run here, so add the known message without it.
        db.execute_batch(
            "DROP TRIGGER needs_messages;
             INSERT INTO message (guid, text, handle_id, service, date) VALUES ('known', 'From the database', 2, 'iMessage', 600000000);
             INSERT INTO chat_message_join VALUES (2, 1);
             CREATE TRIGGER needs_messages AFTER INSERT ON message BEGIN SELECT only_in_messages(new.ROWID); END;",
        )
        .unwrap();
        for (index, transcript) in transcripts.iter().enumerate() {
            folder.save(&format!("2018-01-0{}/Kim.ichat", index + 1), transcript);
        }
        folder
    }

    fn db(&self) -> PathBuf {
        self.0.join("chat.db")
    }

    fn save(&self, name: &str, transcript: &Value) {
        save(&self.0.join("Archive").join(name), transcript);
    }

    fn run(&self, sql: &str) {
        let db = Connection::open(self.db()).unwrap();
        db.execute_batch(sql).unwrap();
    }

    /// Merge, then read one column of every row the query returns.
    fn merged(&self, sql: &str) -> Vec<String> {
        let temp = merge_transcripts(&self.db(), None).expect("messages to add");
        rows(temp.path(), sql)
    }
}

fn rows(path: &Path, sql: &str) -> Vec<String> {
    let db = Connection::open(path).unwrap();
    let mut statement = db.prepare(sql).unwrap();
    statement
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

fn direct(messages: &[Message]) -> Value {
    transcript("iMessage", "", &[KIM], messages)
}

// MARK: Nothing to add
#[test]
fn does_nothing_without_an_archive() {
    assert!(merge_transcripts(&Folder::new(&[]).db(), None).is_none());
}

#[test]
fn does_nothing_when_the_database_has_every_message() {
    let folder = Folder::new(&[direct(&[message("known", 6e8, Some(KIM), "Saved")])]);
    assert!(merge_transcripts(&folder.db(), None).is_none());
}

#[test]
fn does_nothing_when_the_database_is_missing_or_unusable() {
    let folder = Folder::new(&[direct(&[message("A", 5e8, Some(KIM), "Hello")])]);
    assert!(merge_transcripts(&folder.0.join("other.db"), None).is_none());

    folder.run("DROP TABLE chat");
    assert!(merge_transcripts(&folder.db(), None).is_none());
}

// MARK: Messages
#[test]
fn adds_missing_messages_to_their_conversation() {
    let folder = Folder::new(&[
        direct(&[
            message("B", 500_000_060.9, None, "Second"),
            message("A", 500_000_000.0, Some(KIM), "First"),
        ]),
        // Messages saves a conversation again when it is reopened.
        direct(&[
            message("A", 500_000_000.0, Some(KIM), "First"),
            message("known", 6e8, Some(KIM), "Changed"),
        ]),
    ]);

    assert_eq!(
        folder.merged(
            "SELECT concat_ws('|', j.chat_id, m.guid, m.text, m.handle_id, m.date, m.is_from_me)
             FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID ORDER BY m.date"
        ),
        [
            "2|A|First|2|500000000|0",
            "2|B|Second|0|500000060|1",
            "2|known|From the database|2|600000000|0",
        ]
    );
}

#[test]
fn matches_the_date_unit_of_the_database() {
    let folder = Folder::new(&[direct(&[message("A", 500_000_000.5, Some(KIM), "Hello")])]);
    folder.run(&format!(
        "DROP TRIGGER needs_messages; UPDATE message SET date = date * {TIMESTAMP_FACTOR}"
    ));

    assert_eq!(
        folder.merged("SELECT CAST(date AS TEXT) FROM message WHERE guid = 'A'"),
        ["500000000500000000"]
    );
}

#[test]
fn reads_messages_still_in_the_write_ahead_log() {
    let folder = Folder::new(&[direct(&[message("A", 5e8, Some(KIM), "Hello")])]);
    let open = Connection::open(folder.db()).unwrap();
    open.execute_batch(
        "PRAGMA journal_mode = WAL; DROP TRIGGER needs_messages;
         INSERT INTO message (guid, text, date) VALUES ('new', 'Just sent', 700000000);",
    )
    .unwrap();

    assert_eq!(
        folder.merged("SELECT guid FROM message ORDER BY date"),
        ["A", "known", "new"]
    );
}

#[test]
fn keeps_repeated_old_messages_without_a_guid_once() {
    let old = Message {
        guid: None,
        ..message("", 5e8, Some(KIM), "Hello")
    };
    let folder = Folder::new(&[
        direct(std::slice::from_ref(&old)),
        direct(std::slice::from_ref(&old)),
    ]);
    assert_eq!(
        folder.merged("SELECT text FROM message WHERE guid != 'known'"),
        ["Hello"]
    );
}

#[test]
fn skips_files_it_cannot_read() {
    let folder = Folder::new(&[direct(&[message("A", 5e8, Some(KIM), "Hello")])]);
    let day = folder.0.join("Archive/2018-01-01");
    write(day.join("damaged.ichat"), b"bplist00 not really").unwrap();
    write(day.join("empty.ichat"), b"").unwrap();
    write(day.join("notes.txt"), b"hello").unwrap();
    folder.save(
        "2018-01-01/._Kim.ichat",
        &direct(&[message("hidden", 5e8, Some(KIM), "Hello")]),
    );

    assert_eq!(
        folder.merged("SELECT guid FROM message ORDER BY date"),
        ["A", "known"]
    );
}

// MARK: Conversations
#[test]
fn matches_however_the_phone_number_is_written() {
    let folder = Folder::new(&[transcript(
        "iMessage",
        "",
        &["(555) 555-0100"],
        &[message("A", 5e8, Some("5555550100"), "Hello")],
    )]);
    let sql = "SELECT concat_ws('|', chat_id, (SELECT handle_id FROM message m WHERE m.ROWID = message_id)) FROM chat_message_join ORDER BY message_id";
    assert_eq!(folder.merged(sql), ["2|2", "2|2"]);
}

#[test]
fn adds_conversations_the_database_does_not_have() {
    let folder = Folder::new(&[
        transcript(
            "iMessage",
            "",
            &[SAM],
            &[message("A", 5e8, Some(SAM), "One")],
        ),
        transcript(
            "iMessage",
            "chat77",
            &[KIM, SAM],
            &[message("B", 5e8 + 1.0, Some(SAM), "Two")],
        ),
    ]);
    assert_eq!(
        folder.merged(
            "SELECT concat_ws('|', c.guid, c.style, c.chat_identifier, c.service_name,
                (SELECT group_concat(h.id, ',' ORDER BY h.id) FROM chat_handle_join j JOIN handle h ON h.ROWID = j.handle_id WHERE j.chat_id = c.ROWID),
                (SELECT group_concat(m.guid) FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id WHERE j.chat_id = c.ROWID))
             FROM chat c WHERE c.ROWID > 2 ORDER BY c.guid"
        ),
        [
            "iMessage;+;chat77|43|chat77|iMessage|+15555550100,sam@example.com|B",
            "iMessage;-;sam@example.com|45|sam@example.com|iMessage|sam@example.com|A",
        ]
    );
}

#[test]
fn keeps_a_group_apart_from_a_member_with_the_same_identifier() {
    let folder = Folder::new(&[transcript(
        "iMessage",
        KIM,
        &[KIM, SAM],
        &[message("A", 5e8, Some(KIM), "Hello")],
    )]);
    let chats = folder.merged("SELECT CAST(chat_id AS TEXT) FROM chat_message_join");
    assert_eq!(chats.len(), 2);
    assert_ne!(chats[0], chats[1]);
}

#[test]
fn added_conversations_keep_their_id_when_the_database_grows() {
    let folder = Folder::new(&[transcript(
        "iMessage",
        "",
        &[SAM],
        &[message("A", 5e8, Some(SAM), "Hello")],
    )]);
    let sql = "SELECT CAST(ROWID AS TEXT) FROM chat WHERE chat_identifier = 'sam@example.com'";
    let before = folder.merged(sql);
    folder.run("INSERT INTO chat (guid, chat_identifier) VALUES ('iMessage;-;new', 'new')");

    assert_eq!(folder.merged(sql), before);
    let id: i64 = before[0].parse().unwrap();
    assert!(id >= FIRST_ADDED_CHAT && i32::try_from(id).is_ok());
}

// MARK: Attachments
#[test]
fn finds_attached_files_on_disk() {
    let text = placeholders(4);
    let mut photos = message("A", 5e8, Some(KIM), &text);
    photos.files = &[
        ("G1", "one.jpeg"),
        ("G2", "two.mov"),
        ("G3", "gone.png"),
        ("G4", "known.gif"),
    ];
    let folder = Folder::new(&[direct(&[photos])]);
    folder.run("INSERT INTO attachment (guid, filename) VALUES ('G4', 'kept')");
    let attachments = folder.0.join("Attachments");
    for (path, content) in [
        ("0a/10/G1/one.jpeg", "12345"),
        ("0a/10/G1/other.jpeg", "wrong"),
        ("0a/10/G1/._one.jpeg", "hidden"),
        ("ff/15/G2/renamed.mov", "123"),
        // Another photo's file must never stand in for a missing one.
        ("ff/15/G9/gone.png", "not this one"),
    ] {
        let path = attachments.join(path);
        create_dir_all(path.parent().unwrap()).unwrap();
        write(path, content).unwrap();
    }

    let actual = folder.merged(
        "SELECT concat_ws('|', a.guid, replace(coalesce(a.filename, 'missing'), '\\', '/'), a.transfer_name, a.mime_type, a.total_bytes)
         FROM message_attachment_join j JOIN attachment a ON a.ROWID = j.attachment_id ORDER BY j.ROWID",
    );
    let root = attachments.to_string_lossy().replace('\\', "/");
    assert_eq!(
        actual,
        [
            format!("G1|{root}/0a/10/G1/one.jpeg|one.jpeg|image/jpeg|5"),
            format!("G2|{root}/ff/15/G2/renamed.mov|two.mov|video/quicktime|3"),
            "G3|missing|gone.png|image/png|0".to_string(),
            "G4|kept|0".to_string(),
        ]
    );
}

#[test]
fn guesses_types_from_names() {
    assert_eq!(mime_type("IMG_0001.JPG"), Some("image/jpeg"));
    assert_eq!(mime_type("clip.MOV"), Some("video/quicktime"));
    assert_eq!(mime_type("unknown.xyz"), None);
    assert_eq!(mime_type("none"), None);
}

#[test]
fn normalizes_addresses() {
    for written in [
        "+15555550100",
        "15555550100",
        "5555550100",
        "+1 (555) 555-0100",
    ] {
        assert_eq!(normalize_address(written), "+15555550100");
    }
    assert_eq!(normalize_address("Sam@Example.com"), "sam@example.com");
    assert_eq!(normalize_address("+447700900123"), "+447700900123");
    assert_eq!(normalize_address("22395"), "22395");
}

// MARK: Data source
fn options(folder: &Folder) -> Options {
    let mut options = Options::fake_options(ExportType::Txt);
    options.db_path = folder.db();
    options
}

#[test]
fn data_source_reads_the_merged_copy_and_cleans_up() {
    let folder = Folder::new(&[direct(&[message("A", 5e8, Some(KIM), "Hello")])]);
    let original = read(folder.db()).unwrap();

    let source = DataSource::from(&options(&folder)).unwrap();
    let count: i64 = source
        .db()
        .query_row("SELECT count(*) FROM message", [], |row| row.get(0))
        .unwrap();
    let temp = PathBuf::from(source.db().path().unwrap());
    assert_eq!(count, 2);
    assert_ne!(temp, folder.db());
    assert!(temp.is_file());

    drop(source);
    assert!(!temp.exists());
    assert_eq!(read(folder.db()).unwrap(), original);
}

#[test]
fn data_source_finds_the_archive_in_the_attachment_root() {
    let folder = Folder::new(&[direct(&[message("A", 5e8, Some(KIM), "Hello")])]);
    let elsewhere = unique_test_dir("archive-db").join("copy.db");
    std::fs::copy(folder.db(), &elsewhere).unwrap();
    let mut options = options(&folder);
    options.db_path = elsewhere;
    options.attachment_root = Some(folder.0.to_string_lossy().into_owned());

    let source = DataSource::from(&options).unwrap();
    let count: i64 = source
        .db()
        .query_row("SELECT count(*) FROM message", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 2);
}

#[test]
fn data_source_opens_the_original_when_there_is_nothing_to_add() {
    let folder = Folder::new(&[]);
    let options = options(&folder);
    assert_eq!(options.platform, Platform::macOS);
    let source = DataSource::from(&options).unwrap();
    assert_eq!(
        PathBuf::from(source.db().path().unwrap())
            .canonicalize()
            .unwrap(),
        folder.db().canonicalize().unwrap()
    );
}
