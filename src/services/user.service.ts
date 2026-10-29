import { User, IUser } from '../models/user.model.js';
import { ApiError } from '../utils/apiError.js';

export class UserService {
  static async getAllUsers(options: {
    page?: number;
    limit?: number;
    search?: string;
    role?: string;
  }): Promise<{ users: IUser[]; total: number; totalPages: number }> {
    const page = options.page && options.page > 0 ? options.page : 1;
    const limit = options.limit && options.limit > 0 ? options.limit : 10;
    const skip = (page - 1) * limit;

    const query: Record<string, unknown> = {};

    if (options.role) {
      query.role = options.role;
    }

    if (options.search) {
      query.$or = [
        { name: { $regex: options.search, $options: 'i' } },
        { email: { $regex: options.search, $options: 'i' } },
        { phone: { $regex: options.search, $options: 'i' } },
      ];
    }

    const [users, total] = await Promise.all([
      User.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit),
      User.countDocuments(query),
    ]);

    return {
      users,
      total,
      totalPages: Math.ceil(total / limit),
    };
  }

  static async getUserById(userId: string): Promise<IUser> {
    const user = await User.findById(userId);
    if (!user) {
      throw ApiError.notFound('User not found.');
    }
    return user;
  }

  static async updateUser(
    userId: string,
    updateData: Partial<IUser>
  ): Promise<IUser> {
    const user = await User.findByIdAndUpdate(userId, { $set: updateData }, { new: true });
    if (!user) {
      throw ApiError.notFound('User not found.');
    }
    return user;
  }

  static async deleteUser(userId: string): Promise<void> {
    const user = await User.findByIdAndDelete(userId);
    if (!user) {
      throw ApiError.notFound('User not found.');
    }
  }
}

