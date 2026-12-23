/*!
 Adds messages that survive only in saved transcripts to what the exporter reads.

 A Mac set to keep history writes every conversation to `Archive/<day>/<name>.ichat` beside
 `chat.db`. The database can lose messages, for example when Messages is set up again, while the
 transcripts stay. When they hold messages the database does not, merge both into a temporary copy
 of the database, so the conversation list, date filter and export work on it unchanged. The
 original files are only ever read.
*/

mod transcript;

use std::{
    collections::{BTreeMap, HashMap, HashSet, hash_map::Entry},
    env::temp_dir,
    fs::{OpenOptions, read_dir, remove_file},
    path::{Path, PathBuf},
    process,
    sync::atomic::{AtomicUsize, Ordering},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use imessage_database::{
    rusqlite::{Connection, ToSql, params_from_iter},
    tables::table::get_connection,
    util::dates::{TIMESTAMP_FACTOR, to_epoch_seconds},
};

use crate::app::{data_source::TempDatabase, error::RuntimeError};
use transcript::{SavedMessage, Transcript};

const ARCHIVE_DIR: &str = "Archive";
const ATTACHMENTS_DIR: &str = "Attachments";
const TRANSCRIPT_EXTENSION: &str = "ichat";
const TEMP_PREFIX: &str = "imessage-exporter-archive-";
/// Age at which a temporary database must have been left by an export that was stopped.
const STALE_AFTER: Duration = Duration::from_secs(24 * 60 * 60);
/// Transcripts sit in a folder per day. Allow for a little more nesting than that.
const MAX_DEPTH: usize = 4;
const MAX_THREADS: usize = 8;

/// `chat.style` of a one-on-one conversation.
const STYLE_DIRECT: i64 = 45;
/// `chat.style` of a group conversation.
const STYLE_GROUP: i64 = 43;
/// Row IDs from here on belong to conversations found only in transcripts.
const FIRST_ADDED_CHAT: i64 = 1_000_000_000;

/// Build a temporary database that also holds the messages found only in saved transcripts.
///
/// Return `None` when there is nothing to add. A failure leaves the export exactly as it would be
/// without transcripts, so it is reported and also returns `None`.
pub(super) fn merge_transcripts(
    db_path: &Path,
    attachment_root: Option<&str>,
) -> Option<TempDatabase> {
    let root = db_path
        .parent()
        .into_iter()
        .chain(attachment_root.map(Path::new))
        .find(|root| root.join(ARCHIVE_DIR).is_dir())?;

    match try_merge(db_path, root) {
        Ok(merged) => merged,
        Err(why) => {
            eprintln!(
                "warning: unable to add saved transcripts: {why}\nContinuing with the messages database alone..."
            );
            None
        }
    }
}

fn try_merge(db_path: &Path, root: &Path) -> Result<Option<TempDatabase>, RuntimeError> {
    let paths = transcript_paths(&root.join(ARCHIVE_DIR));
    if paths.is_empty() {
        return Ok(None);
    }
    // Leave a database that cannot be opened to the caller, which reports it.
    let Ok(source) = get_connection(db_path) else {
        return Ok(None);
    };

    let (transcripts, unreadable) = read_transcripts(&paths);
    if unreadable > 0 {
        eprintln!("warning: skipped {unreadable} saved transcripts that could not be read");
    }
    let conversations = new_conversations(transcripts, &message_guids(&source)?);
    if conversations.is_empty() {
        return Ok(None);
    }

    remove_stale_databases();
    let temp = create_temp_database()?;
    // Unlike copying the file, this includes changes still in the write-ahead log.
    source.execute("VACUUM INTO ?1", [temp.path().to_string_lossy()])?;
    drop(source);

    let added = add_conversations(temp.path(), &root.join(ATTACHMENTS_DIR), &conversations)?;
    eprintln!("Added {added} messages from saved transcripts");
    Ok(Some(temp))
}

// MARK: Reading
/// List transcripts in a stable order.
fn transcript_paths(archive: &Path) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let mut pending = vec![(archive.to_path_buf(), 0)];
    while let Some((dir, depth)) = pending.pop() {
        for entry in read_dir(dir).into_iter().flatten().flatten() {
            // Skip hidden files, including the `._` companions macOS writes to other file systems.
            if entry.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            let path = entry.path();
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                if depth < MAX_DEPTH {
                    pending.push((path, depth + 1));
                }
            } else if path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case(TRANSCRIPT_EXTENSION))
            {
                paths.push(path);
            }
        }
    }
    paths.sort_unstable();
    paths
}

/// Parse transcripts in parallel. Return them in the order given, and how many were unreadable.
fn read_transcripts(paths: &[PathBuf]) -> (Vec<Transcript>, usize) {
    let threads = thread::available_parallelism().map_or(1, |count| count.get().min(MAX_THREADS));
    let next = AtomicUsize::new(0);
    let worker = || {
        let mut read = Vec::new();
        loop {
            let index = next.fetch_add(1, Ordering::Relaxed);
            let Some(path) = paths.get(index) else {
                return read;
            };
            read.push((index, Transcript::from_file(path)));
        }
    };

    let mut read: Vec<(usize, Result<Transcript, String>)> = thread::scope(|scope| {
        let workers: Vec<_> = (0..threads).map(|_| scope.spawn(worker)).collect();
        workers
            .into_iter()
            .flat_map(|worker| worker.join().unwrap_or_default())
            .collect()
    });
    read.sort_unstable_by_key(|(index, _)| *index);

    let transcripts: Vec<Transcript> = read.into_iter().filter_map(|(_, t)| t.ok()).collect();
    let unreadable = paths.len() - transcripts.len();
    (transcripts, unreadable)
}

fn message_guids(db: &Connection) -> Result<HashSet<String>, RuntimeError> {
    let mut statement = db.prepare("SELECT guid FROM message")?;
    let guids = statement.query_map([], |row| row.get(0))?;
    Ok(guids.collect::<Result<_, _>>()?)
}

// MARK: Conversations
/// Identifies a conversation across transcripts and the database.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
enum ConversationKey {
    /// Normalized address of the other person.
    Direct(String),
    /// Lowercase chat identifier.
    Group(String),
}

/// A conversation with messages the database does not have.
struct Conversation {
    /// Identifier as written in the transcript.
    identifier: String,
    service: String,
    others: Vec<String>,
    messages: Vec<(String, SavedMessage)>,
}

/// Group transcripts into conversations, keeping only messages missing from the database.
///
/// Messages saves a conversation again each time it is closed, so transcripts repeat messages.
fn new_conversations(
    transcripts: Vec<Transcript>,
    known: &HashSet<String>,
) -> BTreeMap<ConversationKey, Conversation> {
    let mut conversations: BTreeMap<ConversationKey, Conversation> = BTreeMap::new();
    let mut seen = HashSet::new();

    for transcript in transcripts {
        let (key, identifier) = match (&transcript.room, transcript.others.as_slice()) {
            (Some(room), _) => (ConversationKey::Group(room.to_lowercase()), room.clone()),
            (None, []) => continue,
            (None, [other]) => (
                ConversationKey::Direct(normalize_address(other)),
                other.clone(),
            ),
            (None, others) => {
                // No identifier was saved, so use the members to tell groups apart.
                let mut members: Vec<_> = others.iter().map(|id| normalize_address(id)).collect();
                members.sort_unstable();
                let identifier = format!("chat{}", stable_hash(&members.join(",")));
                (ConversationKey::Group(identifier.clone()), identifier)
            }
        };

        let conversation = conversations.entry(key).or_insert_with(|| Conversation {
            identifier,
            service: transcript.service,
            others: Vec::new(),
            messages: Vec::new(),
        });
        for other in transcript.others {
            let address = normalize_address(&other);
            if !conversation
                .others
                .iter()
                .any(|known| normalize_address(known) == address)
            {
                conversation.others.push(other);
            }
        }
        for message in transcript.messages {
            let guid = message.guid.clone().unwrap_or_else(|| {
                let content = format!(
                    "{}\n{}\n{:?}\n{}",
                    conversation.identifier, message.seconds, message.sender, message.text
                );
                format!("transcript-{:016x}", stable_hash(&content))
            });
            if !known.contains(&guid) && seen.insert(guid.clone()) {
                conversation.messages.push((guid, message));
            }
        }
    }

    conversations.retain(|_, conversation| !conversation.messages.is_empty());
    conversations
}

/// Reduce the ways a phone number or email address can be written to one.
fn normalize_address(address: &str) -> String {
    if address.contains('@') {
        return address.trim().to_lowercase();
    }
    let compact: String = address
        .chars()
        .filter(|c| !matches!(c, ' ' | '\u{a0}' | '(' | ')' | '-' | '.'))
        .collect();
    let all_digits = compact.chars().all(|c| c.is_ascii_digit());
    match compact.len() {
        10 if all_digits => format!("+1{compact}"),
        11 if all_digits && compact.starts_with('1') => format!("+{compact}"),
        _ => compact.to_lowercase(),
    }
}

/// FNV-1a. The standard library's hasher may change between versions.
fn stable_hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

// MARK: Temporary database
/// Reserve a file only the current user can read.
fn create_temp_database() -> Result<TempDatabase, RuntimeError> {
    static COUNTER: AtomicUsize = AtomicUsize::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_nanos());
    let count = COUNTER.fetch_add(1, Ordering::Relaxed);
    let path = temp_dir().join(format!("{TEMP_PREFIX}{}-{nanos}-{count}.db", process::id()));

    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(&path)?;
    Ok(TempDatabase::new(path))
}

/// Remove databases left behind by exports that were stopped before they could clean up.
fn remove_stale_databases() {
    for entry in read_dir(temp_dir()).into_iter().flatten().flatten() {
        let is_stale = entry.file_name().to_string_lossy().starts_with(TEMP_PREFIX)
            && entry
                .metadata()
                .and_then(|metadata| metadata.modified())
                .is_ok_and(|modified| modified.elapsed().is_ok_and(|age| age > STALE_AFTER));
        if is_stale {
            let _ = remove_file(entry.path());
        }
    }
}

// MARK: Writing
/// Inserts rows, leaving out columns this version of the database does not have.
struct Inserter {
    sql: String,
    kept: Vec<usize>,
}

impl Inserter {
    fn new(db: &Connection, table: &str, columns: &[&str]) -> Result<Self, RuntimeError> {
        let mut statement = db.prepare("SELECT lower(name) FROM pragma_table_info(?1)")?;
        let existing: HashSet<String> = statement
            .query_map([table], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        let kept: Vec<usize> = (0..columns.len())
            .filter(|index| existing.contains(&columns[*index].to_lowercase()))
            .collect();
        let names: Vec<&str> = kept.iter().map(|index| columns[*index]).collect();
        Ok(Self {
            sql: format!(
                "INSERT INTO {table} ({}) VALUES ({})",
                names.join(", "),
                vec!["?"; names.len()].join(", ")
            ),
            kept,
        })
    }

    /// Insert one row, given a value for every column passed to [`Inserter::new`].
    fn insert(&self, db: &Connection, values: &[&dyn ToSql]) -> Result<i64, RuntimeError> {
        let values = self.kept.iter().map(|index| values[*index]);
        db.prepare_cached(&self.sql)?
            .execute(params_from_iter(values))?;
        Ok(db.last_insert_rowid())
    }
}

/// Write the conversations and return the number of messages added.
fn add_conversations(
    path: &Path,
    attachments_dir: &Path,
    conversations: &BTreeMap<ConversationKey, Conversation>,
) -> Result<usize, RuntimeError> {
    let mut connection = Connection::open(path)?;
    // The file is discarded on any failure, so it does not need crash protection.
    connection.execute_batch("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;")?;
    let db = connection.transaction()?;
    // Some triggers call functions that exist only inside Messages.
    drop_triggers(&db)?;

    let latest: i64 = db.query_row("SELECT coalesce(max(date), 0) FROM message", [], |r| {
        r.get(0)
    })?;
    let uses_seconds = latest > 0 && to_epoch_seconds(latest) == latest;

    let mut handles = Handles::load(&db)?;
    let mut chats = Chats::load(&db)?;
    let mut files = Files::load(&db, attachments_dir)?;

    let mut messages = Vec::new();
    for (key, conversation) in conversations {
        let chat = chats.find_or_add(&db, key, conversation, &mut handles)?;
        for (guid, message) in &conversation.messages {
            messages.push((chat, &conversation.service, guid, message));
        }
    }
    // The export sorts by date alone, so row order decides between messages sent together.
    messages.sort_by(|a, b| a.3.seconds.total_cmp(&b.3.seconds));

    let message_rows = Inserter::new(
        &db,
        "message",
        &[
            "guid",
            "text",
            "handle_id",
            "service",
            "date",
            "is_from_me",
            "is_finished",
            "is_sent",
            "is_delivered",
            "is_read",
            "cache_has_attachments",
        ],
    )?;
    let chat_joins = Inserter::new(
        &db,
        "chat_message_join",
        &["chat_id", "message_id", "message_date"],
    )?;
    let added = messages.len();
    for (chat, service, guid, message) in messages {
        let handle = match &message.sender {
            Some(sender) => handles.find_or_add(&db, sender, service)?,
            None => 0,
        };
        #[allow(clippy::cast_possible_truncation, clippy::cast_precision_loss)]
        let date = if uses_seconds {
            message.seconds as i64
        } else {
            (message.seconds * TIMESTAMP_FACTOR as f64) as i64
        };
        let from_me = message.sender.is_none();
        let row = message_rows.insert(
            &db,
            &[
                guid,
                &message.text,
                &handle,
                service,
                &date,
                &from_me,
                &true,
                &from_me,
                &true,
                &true,
                &!message.files.is_empty(),
            ],
        )?;
        chat_joins.insert(&db, &[&chat, &row, &date])?;
        for file in &message.files {
            let attachment = files.find_or_add(&db, file, date, from_me)?;
            db.prepare_cached(
                "INSERT OR IGNORE INTO message_attachment_join (message_id, attachment_id) VALUES (?1, ?2)",
            )?
            .execute([row, attachment])?;
        }
    }
    db.commit()?;
    Ok(added)
}

fn drop_triggers(db: &Connection) -> Result<(), RuntimeError> {
    let mut statement = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")?;
    let names: Vec<String> = statement
        .query_map([], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    for name in names {
        db.execute_batch(&format!("DROP TRIGGER \"{}\"", name.replace('"', "\"\"")))?;
    }
    Ok(())
}

/// Row IDs of `handle`, by normalized address and service.
struct Handles {
    rows: HashMap<String, Vec<(String, i64)>>,
    inserter: Inserter,
}

impl Handles {
    fn load(db: &Connection) -> Result<Self, RuntimeError> {
        let mut rows: HashMap<String, Vec<(String, i64)>> = HashMap::new();
        let mut statement = db.prepare("SELECT id, service, ROWID FROM handle ORDER BY ROWID")?;
        let mut found = statement.query([])?;
        while let Some(row) = found.next()? {
            let id: String = row.get(0)?;
            rows.entry(normalize_address(&id))
                .or_default()
                .push((row.get(1)?, row.get(2)?));
        }
        Ok(Self {
            rows,
            inserter: Inserter::new(db, "handle", &["id", "service"])?,
        })
    }

    /// Prefer the person's handle on the same service, then any handle they have.
    fn find_or_add(
        &mut self,
        db: &Connection,
        id: &str,
        service: &str,
    ) -> Result<i64, RuntimeError> {
        let known = self.rows.entry(normalize_address(id)).or_default();
        if let Some((_, row)) = known
            .iter()
            .find(|(name, _)| name == service)
            .or_else(|| known.first())
        {
            return Ok(*row);
        }
        let row = self.inserter.insert(db, &[&id, &service])?;
        known.push((service.to_string(), row));
        Ok(row)
    }
}

/// Row IDs of `chat`, by conversation and service.
struct Chats {
    rows: HashMap<ConversationKey, Vec<(Option<String>, i64)>>,
    used: HashSet<i64>,
    inserter: Inserter,
}

impl Chats {
    fn load(db: &Connection) -> Result<Self, RuntimeError> {
        let mut rows: HashMap<ConversationKey, Vec<(Option<String>, i64)>> = HashMap::new();
        let mut used = HashSet::new();
        let mut statement = db.prepare(
            "SELECT ROWID, guid, chat_identifier, service_name FROM chat ORDER BY ROWID",
        )?;
        let mut found = statement.query([])?;
        while let Some(row) = found.next()? {
            let rowid: i64 = row.get(0)?;
            used.insert(rowid);
            // A GUID reads `iMessage;-;+15555550100`, with `+` in the middle for a group.
            let guid: String = row.get(1)?;
            let mut parts = guid.splitn(3, ';').skip(1);
            let is_group = parts.next() == Some("+");
            let identifier: Option<String> = row.get(2)?;
            let Some(identifier) = identifier.as_deref().or_else(|| parts.next()) else {
                continue;
            };
            let key = if is_group {
                ConversationKey::Group(identifier.to_lowercase())
            } else {
                ConversationKey::Direct(normalize_address(identifier))
            };
            rows.entry(key).or_default().push((row.get(3)?, rowid));
        }
        Ok(Self {
            rows,
            used,
            inserter: Inserter::new(
                db,
                "chat",
                &["ROWID", "guid", "style", "chat_identifier", "service_name"],
            )?,
        })
    }

    fn find_or_add(
        &mut self,
        db: &Connection,
        key: &ConversationKey,
        conversation: &Conversation,
        handles: &mut Handles,
    ) -> Result<i64, RuntimeError> {
        let Conversation {
            identifier,
            service,
            ..
        } = conversation;
        if let Some(known) = self.rows.get(key)
            && let Some((_, row)) = known
                .iter()
                .find(|(name, _)| name.as_ref() == Some(service))
                .or_else(|| known.first())
        {
            return Ok(*row);
        }

        let (separator, style) = match key {
            ConversationKey::Direct(_) => ('-', STYLE_DIRECT),
            ConversationKey::Group(_) => ('+', STYLE_GROUP),
        };
        let guid = format!("{service};{separator};{identifier}");
        let row = self.new_row_id(&guid);
        self.inserter
            .insert(db, &[&row, &guid, &style, identifier, service])?;
        for other in &conversation.others {
            let handle = handles.find_or_add(db, other, service)?;
            db.prepare_cached(
                "INSERT OR IGNORE INTO chat_handle_join (chat_id, handle_id) VALUES (?1, ?2)",
            )?
            .execute([row, handle])?;
        }
        Ok(row)
    }

    /// Derive a row ID from the conversation itself.
    ///
    /// The app lists conversations in one run and exports the chosen IDs in another. Messages can
    /// add rows in between, so counting up from the last ID could name a different conversation.
    fn new_row_id(&mut self, guid: &str) -> i64 {
        let offset = stable_hash(guid) % 1_000_000_000;
        let mut row = FIRST_ADDED_CHAT + i64::try_from(offset).unwrap_or_default();
        while !self.used.insert(row) {
            row += 1;
        }
        row
    }
}

/// Row IDs of `attachment` by GUID, and the files on disk.
struct Files<'a> {
    rows: HashMap<String, i64>,
    dir: &'a Path,
    /// Folders by attachment GUID, listed when first needed.
    folders: Option<HashMap<String, PathBuf>>,
    inserter: Inserter,
}

impl<'a> Files<'a> {
    fn load(db: &Connection, dir: &'a Path) -> Result<Self, RuntimeError> {
        let mut statement = db.prepare("SELECT guid, ROWID FROM attachment")?;
        let rows = statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<_, _>>()?;
        Ok(Self {
            rows,
            dir,
            folders: None,
            inserter: Inserter::new(
                db,
                "attachment",
                &[
                    "guid",
                    "original_guid",
                    "created_date",
                    "filename",
                    "mime_type",
                    "transfer_name",
                    "total_bytes",
                    "is_outgoing",
                ],
            )?,
        })
    }

    fn find_or_add(
        &mut self,
        db: &Connection,
        file: &transcript::SavedFile,
        date: i64,
        from_me: bool,
    ) -> Result<i64, RuntimeError> {
        let entry = match self.rows.entry(file.guid.clone()) {
            Entry::Occupied(known) => return Ok(*known.get()),
            Entry::Vacant(entry) => entry,
        };
        let folders = self
            .folders
            .get_or_insert_with(|| attachment_folders(self.dir));
        // Without a path the export names the file and notes that it is missing.
        let path = folders
            .get(&file.guid)
            .and_then(|folder| file_in_folder(folder, file.name.as_deref()));
        let size = path
            .as_ref()
            .and_then(|path| path.metadata().ok())
            .map_or(0, |metadata| i64::try_from(metadata.len()).unwrap_or(0));
        let name = file.name.clone().or_else(|| {
            let name = path.as_ref()?.file_name()?;
            Some(name.to_string_lossy().into_owned())
        });
        let row = self.inserter.insert(
            db,
            &[
                &file.guid,
                &file.guid,
                &date,
                &path.as_ref().map(|path| path.to_string_lossy()),
                &name.as_deref().and_then(mime_type),
                &name,
                &size,
                &from_me,
            ],
        )?;
        Ok(*entry.insert(row))
    }
}

/// Map each attachment GUID to its folder, `Attachments/<2 hex digits>/<2 digits>/<guid>`.
fn attachment_folders(dir: &Path) -> HashMap<String, PathBuf> {
    let subfolders = |dir: &Path| {
        read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
    };
    let mut folders = HashMap::new();
    for first in subfolders(dir) {
        for second in subfolders(&first.path()) {
            for folder in subfolders(&second.path()) {
                folders.insert(
                    folder.file_name().to_string_lossy().into_owned(),
                    folder.path(),
                );
            }
        }
    }
    folders
}

/// Find a file by name, or the only file in the folder if it was renamed.
fn file_in_folder(folder: &Path, name: Option<&str>) -> Option<PathBuf> {
    let mut files: Vec<_> = read_dir(folder)
        .ok()?
        .flatten()
        .filter(|entry| !entry.file_name().to_string_lossy().starts_with('.'))
        .collect();
    if let Some(named) = files
        .iter()
        .find(|entry| Some(entry.file_name().to_string_lossy().as_ref()) == name)
    {
        return Some(named.path());
    }
    match files.len() {
        1 => files.pop().map(|entry| entry.path()),
        _ => None,
    }
}

/// Guess the MIME type the database would have recorded.
fn mime_type(name: &str) -> Option<&'static str> {
    let extension = Path::new(name).extension()?.to_str()?.to_lowercase();
    Some(match extension.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "heic" => "image/heic",
        "heif" => "image/heif",
        "heics" => "image/heics",
        "tif" | "tiff" => "image/tiff",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "mov" => "video/quicktime",
        "mp4" => "video/mp4",
        "m4v" => "video/x-m4v",
        "3gp" => "video/3gpp",
        "avi" => "video/x-msvideo",
        "m4a" => "audio/x-m4a",
        "mp3" => "audio/mpeg",
        "caf" => "audio/x-caf",
        "amr" => "audio/amr",
        "wav" => "audio/wav",
        "pdf" => "application/pdf",
        "vcf" => "text/vcard",
        "txt" => "text/plain",
        _ => return None,
    })
}

#[cfg(test)]
mod tests;
