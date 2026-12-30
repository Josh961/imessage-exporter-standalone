#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const requiredChecks = [
  {
    file: 'exporter-cli/imessage-database/src/tables/messages/message.rs',
    labels: [
      ['date filter for second and nanosecond timestamps', 'epoch_seconds_sql("m.date")'],
      ['exclusive end date', '{message_seconds} < {end}'],
    ],
  },
  {
    file: 'exporter-cli/imessage-database/src/util/query_context.rs',
    labels: [['date filter for days without a midnight', 'start_of_day']],
  },
  {
    file: 'exporter-cli/imessage-exporter/src/app/options.rs',
    labels: [
      ['list contacts option name', 'OPTION_LIST_CONTACTS'],
      ['selected chat IDs option name', 'OPTION_SELECTED_CHAT_IDS'],
      ['video stills option name', 'OPTION_VIDEO_STILLS'],
      ['list contacts option field', 'list_contacts: bool'],
      ['video stills option field', 'video_stills: bool'],
      ['list contacts clap arg', 'Arg::new(OPTION_LIST_CONTACTS)'],
      ['selected chat IDs clap arg', 'Arg::new(OPTION_SELECTED_CHAT_IDS)'],
      ['video stills clap arg', 'Arg::new(OPTION_VIDEO_STILLS)'],
    ],
  },
  {
    file: 'exporter-cli/imessage-exporter/src/app/runtime.rs',
    labels: [
      ['list contacts dispatch', 'self.options.list_contacts'],
      ['list contacts implementation', 'list_contacts_and_chats'],
      ['list contacts exact chat IDs field', 'chat_ids_field'],
      ['list contacts date normalization', 'to_epoch_seconds(message_date)'],
      ['list contacts group participant handles field', 'list_participant_identifiers'],
      ['DM output protocol', 'CONTACT|'],
      ['group output protocol', 'GROUP|'],
      ['empty filter app error sentinel', 'No chatrooms were found with the supplied contacts.'],
    ],
  },
  {
    file: 'exporter-cli/imessage-exporter/src/app/data_source.rs',
    labels: [['saved transcripts merge', 'merge_transcripts(&db_path']],
  },
  {
    file: 'exporter-cli/imessage-exporter/src/app/archive/mod.rs',
    labels: [
      ['saved transcripts location', 'ARCHIVE_DIR: &str = "Archive"'],
      ['chat IDs that stay the same between listing and export', 'fn new_row_id'],
    ],
  },
  {
    file: 'exporter-cli/imessage-exporter/src/app/archive/transcript.rs',
    labels: [['saved transcripts parser', 'fn from_plist']],
  },
  {
    file: 'exporter-cli/imessage-exporter/src/app/progress.rs',
    labels: [
      ['progress event type', 'ProgressEvent'],
      ['progress JSON stdout prefix', 'PROGRESS_JSON:'],
    ],
  },
  {
    file: 'exporter-cli/imessage-exporter/src/app/compatibility/attachment_manager/manager.rs',
    labels: [['video stills attachment gate', 'fn wants_video_still']],
  },
  {
    file: 'exporter-cli/imessage-exporter/src/app/compatibility/video_still.rs',
    labels: [['video still request stdout prefix', 'VIDEO_STILL_JSON: ']],
  },
  {
    file: 'exporter-cli/imessage-exporter/src/exporters/shared/attachment.rs',
    labels: [['no file name for a video without a still', 'wants_video_still(attachment, config)']],
  },
  {
    file: 'electron-app/src/video-stills.mjs',
    labels: [['video still request parser', 'VIDEO_STILL_JSON: ']],
  },
  {
    file: 'exporter-cli/imessage-exporter/src/app/compatibility/backup.rs',
    labels: [
      ['backup password env name', 'IMESSAGE_EXPORTER_BACKUP_PASSWORD'],
      ['backup password env reader', 'BACKUP_PASSWORD_ENV'],
    ],
  },
  {
    file: 'electron-app/src/main.mjs',
    labels: [
      ['CONTACT parser', 'CONTACT|'],
      ['GROUP parser', 'GROUP|'],
      ['GROUP participant handles parser', 'participantHandles'],
      ['selected chat IDs export', '--chat-ids'],
      ['video stills export', '--video-stills'],
      ['inclusive end date', 'dateRangeArgs(startDate, endDate)'],
      ['progress parser', 'PROGRESS_JSON:'],
      ['CLI no-chat sentinel mapping', 'No chatrooms were found with the supplied contacts.'],
      ['backup password env passthrough', 'IMESSAGE_EXPORTER_BACKUP_PASSWORD'],
    ],
  },
];

const requiredFiles = ['exporter-cli/.standalone-upstream.json', 'scripts/cli-sync/patches'];

const failures = [];

for (const requiredFile of requiredFiles) {
  const fullPath = path.join(repoRoot, requiredFile);
  if (!fs.existsSync(fullPath)) {
    failures.push(`${requiredFile}: missing`);
  }
}

for (const check of requiredChecks) {
  const fullPath = path.join(repoRoot, check.file);
  if (!fs.existsSync(fullPath)) {
    failures.push(`${check.file}: missing`);
    continue;
  }

  const content = fs.readFileSync(fullPath, 'utf8');
  for (const [label, needle] of check.labels) {
    if (!content.includes(needle)) {
      failures.push(`${check.file}: missing ${label} (${needle})`);
    }
  }
}

const rejectFiles = [];
collectFiles(path.join(repoRoot, 'exporter-cli'), (file) => {
  if (file.endsWith('.rej')) {
    rejectFiles.push(path.relative(repoRoot, file));
  }
  if (/\.(rs|toml|lock|md|json)$/.test(file)) {
    const content = fs.readFileSync(file, 'utf8');
    if (content.includes('<<<<<<<') || content.includes('>>>>>>>')) {
      failures.push(`${path.relative(repoRoot, file)}: contains conflict markers`);
    }
  }
});

for (const rejectFile of rejectFiles) {
  failures.push(`${rejectFile}: unresolved patch reject`);
}

if (failures.length > 0) {
  console.error('CLI Electron contract check failed:');
  for (const failure of failures) {
    console.error(`  - ${failure}`);
  }
  process.exit(1);
}

console.log('CLI Electron contract check passed.');

function collectFiles(dir, callback) {
  if (!fs.existsSync(dir)) {
    return;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'target' || entry.name === '.git') {
        continue;
      }
      collectFiles(fullPath, callback);
    } else {
      callback(fullPath);
    }
  }
}
