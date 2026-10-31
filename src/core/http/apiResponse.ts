/**
 * ApiResponse: the single success-response shape `{ success, message, data, meta }`
 * used by every controller, so both frontends parse responses the same way.
 */
import { Response } from 'express';

export interface MetaData {
  page?: number;
  limit?: number;
  total?: number;
  totalPages?: number;
  [key: string]: unknown;
}

export class ApiResponse<T = unknown> {
  public success: boolean;
  public message: string;
  public data?: T;
  public meta?: MetaData;

  constructor(success: boolean, message: string, data?: T, meta?: MetaData) {
    this.success = success;
    this.message = message;
    if (data !== undefined) this.data = data;
    if (meta !== undefined) this.meta = meta;
  }

  static success<T>(res: Response, message = 'Success', data?: T, meta?: MetaData, statusCode = 200) {
    return res.status(statusCode).json(new ApiResponse(true, message, data, meta));
  }

  static created<T>(res: Response, message = 'Resource created successfully', data?: T) {
    return res.status(201).json(new ApiResponse(true, message, data));
  }
}

