export type BackupSource = "mac-messages" | "iphone-backup";

export interface Contact {
  type: "CONTACT" | "GROUP";
  contact: string;
  messageCount: number;
  firstMessageDate: string;
  lastMessageDate: string;
  participants?: string;
  participantHandles?: string;
  chatIds?: string;
  displayName?: string;
}

export interface IPhoneBackup {
  id: string;
  path: string;
  folderName: string;
  backupDate: Date;
  isComplete: boolean;
}

export interface ExportProgress {
  phase:
    | "scanning"
    | "exporting"
    | "copying-attachments"
    | "finalizing"
    | "zipping"
    | "cleaning-up"
    | "complete";
  current: number;
  total: number;
  percentage: number;
  message?: string;
}

export interface ExportResult {
  success: boolean;
  zipPath?: string;
  hasMessages?: boolean;
  error?: string;
  errorCode?: ExporterErrorCode;
}

export interface ExportParams {
  inputFolder: string;
  outputFolder: string;
  startDate: string;
  endDate?: string;
  selectedContacts: (string | string[])[];
  selectedChatIds?: string[];
  backupPassword?: string;
  debugMode: boolean;
  isFullExport?: boolean;
  isFilteredExport?: boolean;
}

export type ExporterErrorCode =
  | "NO_CHAT_MATCH"
  | "ENCRYPTED_BACKUP_PASSWORD_REQUIRED"
  | "INVALID_BACKUP_PASSWORD";

export interface BackupLocationStatus {
  id: string;
  label: string;
  defaultPath: string;
  exists: boolean;
  isLink: boolean;
  linkTarget: string | null;
  targetExists: boolean;
  backupCount: number;
  previousPaths: string[];
  previousBackupCount: number;
}

export interface BackupLocationsResult {
  success: boolean;
  locations: BackupLocationStatus[];
  error?: string;
}

export type BackupLocationActionResult =
  | { success: true; location: BackupLocationStatus }
  | { success: false; location?: never; error: string };

export type StoredBackupSource = "current" | "previous";

export interface StoredBackup {
  folderName: string;
  path: string;
  source: StoredBackupSource;
  backupDate: Date;
  sizeBytes: number;
}

export interface StoredBackupsResult {
  success: boolean;
  backups: StoredBackup[];
  error?: string;
}

export interface DeleteStoredBackupResult {
  success: boolean;
  error?: string;
}

export interface ListContactsOptions {
  backupPassword?: string;
}

export type ListContactsResult =
  | { success: true; contacts: Contact[] }
  | { success: false; contacts?: never; error?: string; errorCode?: ExporterErrorCode };

export interface ImageConverterStatus {
  // False on platforms with a built-in converter (macOS)
  needed: boolean;
  available: boolean;
}

export type ImageConverterInstallResult =
  | { success: true; error?: never }
  | { success: false; error: string };

export type WizardStep = 1 | 2 | 3 | 4;

export interface WizardState {
  currentStep: WizardStep;
  backupSource: BackupSource | null;
  inputFolder: string;
  backupPassword: string | null;
  outputFolder: string;
  contacts: Contact[];
  selectedContact: Contact | null;
  startDate: string;
  endDate: string;
  exportStatus: "idle" | "exporting" | "success" | "error";
  exportProgress: ExportProgress | null;
  exportError: string | null;
  exportZipPath: string | null;
}

// Electron API types
export interface ElectronAPI {
  getPlatform: () => Promise<string>;
  onShowPermissionsModal: (callback: () => void) => void;
  openSystemPreferences: () => Promise<void>;
  checkFullDiskAccess: () => Promise<boolean>;
  restartApp: () => Promise<void>;
  openExternalLink: (url: string) => Promise<void>;
  expandPath: (inputPath: string) => Promise<string>;
  checkPathExists: (checkPath: string) => Promise<boolean>;
  getNestedFolders: (folderPath: string) => Promise<string[]>;
  getDocumentsFolder: () => Promise<string>;
  selectFolder: (
    currentPath: string,
    type: "input" | "output" | "backup-target",
  ) => Promise<string | null>;
  showItemInFolder: (filePath: string) => Promise<void>;
  getLastInputFolder: () => Promise<string>;
  getLastOutputFolder: () => Promise<string>;
  saveLastInputFolder: (folder: string) => Promise<void>;
  saveLastOutputFolder: (folder: string) => Promise<void>;
  getDefaultMessagesFolder: () => Promise<string>;
  scanIphoneBackups: () => Promise<{ success: boolean; backups: IPhoneBackup[]; error?: string }>;
  getBackupLocations: () => Promise<BackupLocationsResult>;
  relocateBackupLocation: (
    locationId: string,
    targetBase: string,
  ) => Promise<BackupLocationActionResult>;
  revertBackupLocation: (locationId: string) => Promise<BackupLocationActionResult>;
  listStoredBackups: (locationId: string) => Promise<StoredBackupsResult>;
  deleteStoredBackup: (
    locationId: string,
    source: StoredBackupSource,
    folderName: string,
  ) => Promise<DeleteStoredBackupResult>;
  getImageConverterStatus: () => Promise<ImageConverterStatus>;
  installImageConverter: () => Promise<ImageConverterInstallResult>;
  listContacts: (inputFolder: string, options?: ListContactsOptions) => Promise<ListContactsResult>;
  runExporter: (exportParams: ExportParams) => Promise<ExportResult>;
  onExportProgress: (callback: (data: ExportProgress) => void) => () => void;
}

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}
