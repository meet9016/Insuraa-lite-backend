/**
 * Permanent storage of policy PDFs attached to saved policies.
 *
 * This milestone: the backend server's disk (POLICY_DOCUMENTS_DIR, default ./storage/policy-documents),
 * one folder per company: <root>/<tenantId>/<documentId>.pdf. Everything goes through the
 * DocumentStore interface, so S3-compatible storage can replace it later without other changes.
 * Limits of the disk version: one backend server only (files are on that server), and back the
 * folder up with the server. PDFs are never stored in MongoDB.
 * Access: only through the policy endpoints, i.e. a signed-in member of the company whose policy
 * lists the document (the company id is part of the path, the document id is random).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { env } from '../../../config/env.js';

const DOC_ID = /^[a-f0-9]{32}$/;
const TENANT_ID = /^[a-f0-9]{24}$/;

export interface DocumentStore {
  /** Copies a local file in; returns the new document id. */
  saveCopy(tenantId: string, sourcePath: string): Promise<string>;
  /** A readable stream of the document (or of one inclusive byte range), or null when it doesn't exist. */
  open(tenantId: string, documentId: string, range?: { start: number; end: number } | null): Promise<fs.ReadStream | null>;
  remove(tenantId: string, documentId: string): Promise<void>;
}

export class LocalDocumentStore implements DocumentStore {
  private readonly root: string;
  constructor(root = env.POLICY_DOCUMENTS_DIR) {
    this.root = path.resolve(root);
  }

  private fileOf(tenantId: string, documentId: string) {
    if (!TENANT_ID.test(tenantId) || !DOC_ID.test(documentId)) throw new Error('Invalid document reference.');
    return path.join(this.root, tenantId, `${documentId}.pdf`);
  }

  async saveCopy(tenantId: string, sourcePath: string): Promise<string> {
    const documentId = crypto.randomBytes(16).toString('hex');
    const target = this.fileOf(tenantId, documentId);
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fsp.copyFile(sourcePath, target, fs.constants.COPYFILE_EXCL);
    await fsp.chmod(target, 0o600).catch(() => undefined);
    return documentId;
  }

  async open(tenantId: string, documentId: string, range?: { start: number; end: number } | null): Promise<fs.ReadStream | null> {
    const file = this.fileOf(tenantId, documentId);
    if (!(await fsp.access(file).then(() => true, () => false))) return null;
    return fs.createReadStream(file, range ? { start: range.start, end: range.end } : undefined);
  }

  async remove(tenantId: string, documentId: string): Promise<void> {
    await fsp.rm(this.fileOf(tenantId, documentId), { force: true, maxRetries: 5, retryDelay: 100 });
  }
}

let store: DocumentStore | null = null;
export const getDocumentStore = (): DocumentStore => (store ??= new LocalDocumentStore());
export const setDocumentStore = (next: DocumentStore | null) => {
  store = next;
};
