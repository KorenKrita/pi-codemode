export { FileMutationQueue, resolveCanonicalQueueKey, expandHomePath, resolvePathSymlinkSafe } from "./queue.ts";
export { ABSENT_PREIMAGE, WriteIfError, applyEdits, computeContentHash, inspectTextFormat, readLocalFileWithHash, writeIfLocal } from "./write-if.ts";
export { modify } from "./modify.ts";
export { StaleFileTracker, formatStaleFilesNotice, type StaleFileNotice, type StaleFileReason } from "./stale-tracker.ts";
export { UndoStore, UndoTokenVault, type UndoEntry, type UndoMutation, type UndoStoreOptions, type UndoTarget } from "./undo.ts";
export { validateImageStructure, sniffSupportedImageSignature } from "./image-validate.ts";
export {
  classifyFileToolErrorCode,
  makeFileToolError,
  readBlockedImageError,
  readCorruptImageError,
  readDirError,
  readLimitError,
  readNonUtf8Error,
  readNotFoundError,
  writeInvalidBase64Error,
  editNotFoundError,
} from "./tool-errors.ts";
