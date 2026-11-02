/**
 * Where an extraction job's temporary PDF files live while the job runs.
 *
 * Every access goes through this interface, so the storage can match the real deployment:
 *   - LocalDiskStore (this milestone): files on the disk of the instance that received the upload.
 *     `nodeId` identifies that instance; only a worker with the same nodeId may claim the job
 *     (canAccess). Suitable for one instance, or several instances without a shared disk.
 *   - A shared store (S3, a mounted volume) can be added later: it would report a shared nodeId and
 *     let any instance claim the job. No job code changes.
 * PDFs are never written to MongoDB.
 */
export interface TempFileStore {
  /** The instance whose files this store can reach. */
  readonly nodeId: string;
  /** Folder for files still being uploaded (multer writes here); created on first use. */
  incomingDir(): Promise<string>;
  /** Takes an uploaded file into the store under a new random key. Returns the key. */
  adopt(uploadedPath: string): Promise<string>;
  /** A new, empty key for a file the job will write (e.g. the 12-page copy). */
  newKey(): string;
  /** Local path of a key (for the PDF worker thread). */
  pathOf(key: string): string;
  exists(key: string): Promise<boolean>;
  /** SHA-256 (hex) of the stored file, or null when it is missing. */
  sha256(key: string): Promise<string | null>;
  read(key: string): Promise<Buffer>;
  size(key: string): Promise<number | null>;
  /** Deletes the file; a missing file is fine. */
  remove(key: string): Promise<void>;
  /** Whether a job stored on `nodeId` can be processed through this store. */
  canAccess(nodeId: string): boolean;
  /** Deletes every stored file whose key is not in `keep` (startup and periodic cleanup). Returns the count. */
  sweep(keep: Set<string>, olderThanMs?: number): Promise<number>;
}
