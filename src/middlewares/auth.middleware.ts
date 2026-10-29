import { Request, Response, NextFunction } from 'express';
import { ApiError } from '../utils/apiError.js';
import { verifyAccessToken } from '../utils/jwt.js';
import { User } from '../modules/user/user.model.js';
import { UserRoleType } from '../constants/roles.js';

export const authenticate = async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
  try {
    let token: string | undefined;

    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
      token = req.headers.authorization.split(' ')[1];
    } else if (req.cookies && req.cookies.accessToken) {
      token = req.cookies.accessToken;
    }

    if (!token) {
      throw ApiError.unauthorized('Authentication token is missing. Please log in.');
    }

    const decoded = verifyAccessToken(token);

    const user = await User.findById(decoded.userId);
    if (!user) {
      throw ApiError.unauthorized('User associated with this token no longer exists.');
    }

    if (!user.isActive) {
      throw ApiError.forbidden('Your account has been deactivated. Please contact administrator.');
    }

    req.user = user;
    next();
  } catch (error: unknown) {
    if (error instanceof ApiError) {
      next(error);
    } else if ((error as Error).name === 'JsonWebTokenError') {
      next(ApiError.unauthorized('Invalid authentication token.'));
    } else if ((error as Error).name === 'TokenExpiredError') {
      next(ApiError.unauthorized('Token expired. Please refresh your session or log in again.'));
    } else {
      next(ApiError.unauthorized('Failed to authenticate token.'));
    }
  }
};

export const authorize = (...roles: UserRoleType[]) => {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      return next(ApiError.unauthorized('Authentication required'));
    }

    if (!roles.includes(req.user.role)) {
      return next(
        ApiError.forbidden(
          `User role '${req.user.role}' is not authorized to access this resource. Required roles: ${roles.join(', ')}`
        )
      );
    }

    next();
  };
};

