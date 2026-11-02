/**
 * Receives ONE PDF upload (multipart field `file`) straight to the temporary store's incoming folder
 * on disk (never into memory), under a random name. Limits: PDF_MAX_FILE_SIZE_MB, one file, a few
 * small text fields. The browser's file type is not trusted: the content is checked afterwards
 * (ExtractionService.submit). Upload errors become clear 400/413 responses; partial files are removed.
 */
import crypto from 'node:crypto';
import { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { env } from '../../../config/env.js';
import { ApiError } from '../../../core/http/apiError.js';
import { getTempFileStore } from '../../platform/extractions/storage/localDiskStore.js';

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    getTempFileStore()
      .incomingDir()
      .then((dir) => cb(null, dir), (error) => cb(error as Error, ''));
  },
  filename: (_req, _file, cb) => cb(null, `${crypto.randomBytes(16).toString('hex')}.upload`),
});

export const receivePdf = (req: Request, res: Response, next: NextFunction): void => {
  const handler = multer({
    storage,
    limits: { fileSize: env.PDF_MAX_FILE_SIZE_MB * 1024 * 1024, files: 1, fields: 4, fieldSize: 1024, parts: 6 },
  }).single('file');
  handler(req, res, (error: unknown) => {
    if (!error) return next();
    if (error instanceof multer.MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') return next(new ApiError(413, `The PDF is larger than ${env.PDF_MAX_FILE_SIZE_MB} MB.`, undefined, 'FILE_TOO_LARGE'));
      if (error.code === 'LIMIT_FILE_COUNT' || error.code === 'LIMIT_UNEXPECTED_FILE') return next(ApiError.badRequest('Upload one PDF at a time, in the "file" field.', 'ONE_FILE_ONLY'));
      return next(ApiError.badRequest('The upload could not be read.', 'UPLOAD_INVALID'));
    }
    return next(ApiError.badRequest('The upload could not be read.', 'UPLOAD_INVALID'));
  });
};
