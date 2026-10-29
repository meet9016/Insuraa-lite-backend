import mongoose from 'mongoose';
import { User, IUser } from '../../models/user.model.js';
import { Customer } from '../../models/customer.model.js';
import { UserRole } from '../../constants/roles.js';
import { ApiError } from '../../utils/apiError.js';
import {
  generateAccessToken,
  generateRefreshToken,
  JwtUserPayload,
} from '../../utils/jwt.js';
import {
  SuperAdminLoginInput,
  CreateUserInput,
  UpdateUserInput,
} from '../../validations/super-admin.validation.js';

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}

export class SuperAdminService {
  /**
   * Super Admin Login
   */
  static async login(input: SuperAdminLoginInput): Promise<{ user: IUser; tokens: AuthTokens }> {
    const user = await User.findOne({ email: input.email.toLowerCase() }).select('+password +refreshToken');
    if (!user) {
      throw ApiError.unauthorized('Invalid email or password.');
    }

    if (!user.isActive) {
      throw ApiError.forbidden('Your account is deactivated. Contact platform owner.');
    }

    if (user.role !== UserRole.SUPER_ADMIN) {
      throw ApiError.forbidden('Access denied. Super Admin privileges required.');
    }

    const isMatch = await user.comparePassword(input.password);
    if (!isMatch) {
      throw ApiError.unauthorized('Invalid email or password.');
    }

    const payload: JwtUserPayload = {
      userId: user._id.toString(),
      email: user.email,
      role: user.role,
    };

    const accessToken = generateAccessToken(payload);
    const refreshToken = generateRefreshToken(payload);

    user.refreshToken = refreshToken;
    await user.save();

    return { user, tokens: { accessToken, refreshToken } };
  }

  /**
   * Get Super Admin Profile
   */
  static async getMe(userId: string): Promise<IUser> {
    const user = await User.findById(userId);
    if (!user) {
      throw ApiError.notFound('Super Admin account not found.');
    }
    return user;
  }

  /**
   * Platform-wide Dashboard Statistics
   */
  static async getDashboardStats() {
    const [
      totalUsers,
      totalSuperAdmins,
      totalAdmins,
      totalAgents,
      totalStaff,
      activeUsers,
      inactiveUsers,
      totalCustomers,
      customersByStatus,
      recentUsers,
      recentCustomers,
    ] = await Promise.all([
      User.countDocuments(),
      User.countDocuments({ role: UserRole.SUPER_ADMIN }),
      User.countDocuments({ role: UserRole.ADMIN }),
      User.countDocuments({ role: UserRole.AGENT }),
      User.countDocuments({ role: UserRole.STAFF }),
      User.countDocuments({ isActive: true }),
      User.countDocuments({ isActive: false }),
      Customer.countDocuments(),
      Customer.aggregate([
        { $group: { _id: '$status', count: { $sum: 1 } } }
      ]),
      User.find().sort({ createdAt: -1 }).limit(5).select('-refreshToken'),
      Customer.find().sort({ createdAt: -1 }).limit(5).populate('createdBy', 'name email'),
    ]);

    const statusCounts: Record<string, number> = { Lead: 0, Active: 0, Inactive: 0 };
    customersByStatus.forEach((item: { _id: string; count: number }) => {
      if (item._id) statusCounts[item._id] = item.count;
    });

    const memoryUsage = process.memoryUsage();

    return {
      users: {
        total: totalUsers,
        superAdmins: totalSuperAdmins,
        admins: totalAdmins,
        agents: totalAgents,
        staff: totalStaff,
        active: activeUsers,
        inactive: inactiveUsers,
      },
      customers: {
        total: totalCustomers,
        byStatus: statusCounts,
      },
      recentUsers,
      recentCustomers,
      system: {
        nodeVersion: process.version,
        uptimeSeconds: Math.floor(process.uptime()),
        memoryUsageMb: {
          heapUsed: Math.round(memoryUsage.heapUsed / 1024 / 1024),
          heapTotal: Math.round(memoryUsage.heapTotal / 1024 / 1024),
          rss: Math.round(memoryUsage.rss / 1024 / 1024),
        },
        databaseStatus: mongoose.connection.readyState === 1 ? 'Connected' : 'Disconnected',
      },
    };
  }

  /**
   * Get all users with filters and pagination
   */
  static async getUsers(params: {
    page?: number;
    limit?: number;
    search?: string;
    role?: string;
    isActive?: boolean;
  }) {
    const page = Math.max(1, params.page || 1);
    const limit = Math.max(1, Math.min(100, params.limit || 10));
    const skip = (page - 1) * limit;

    const query: Record<string, unknown> = {};

    if (params.search) {
      const searchRegex = new RegExp(params.search.trim(), 'i');
      query.$or = [{ name: searchRegex }, { email: searchRegex }, { phone: searchRegex }];
    }

    if (params.role) {
      query.role = params.role;
    }

    if (typeof params.isActive === 'boolean') {
      query.isActive = params.isActive;
    }

    const [users, total] = await Promise.all([
      User.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).select('-refreshToken'),
      User.countDocuments(query),
    ]);

    return {
      users,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Get single user by ID
   */
  static async getUserById(id: string): Promise<IUser> {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw ApiError.badRequest('Invalid user ID format.');
    }

    const user = await User.findById(id).select('-refreshToken');
    if (!user) {
      throw ApiError.notFound('User not found.');
    }
    return user;
  }

  /**
   * Create a new user (Super Admin can create any role)
   */
  static async createUser(input: CreateUserInput): Promise<IUser> {
    const existing = await User.findOne({ email: input.email.toLowerCase() });
    if (existing) {
      throw ApiError.conflict('An account with this email address already exists.');
    }

    const user = new User({
      name: input.name,
      email: input.email.toLowerCase(),
      password: input.password,
      role: input.role,
      phone: input.phone,
      isActive: input.isActive !== undefined ? input.isActive : true,
    });

    await user.save();
    return user;
  }

  /**
   * Update an existing user
   */
  static async updateUser(id: string, input: UpdateUserInput): Promise<IUser> {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw ApiError.badRequest('Invalid user ID format.');
    }

    if (input.email) {
      const existing = await User.findOne({
        email: input.email.toLowerCase(),
        _id: { $ne: id },
      });
      if (existing) {
        throw ApiError.conflict('Email address is already used by another account.');
      }
      input.email = input.email.toLowerCase();
    }

    const user = await User.findByIdAndUpdate(
      id,
      { $set: input },
      { new: true, runValidators: true }
    ).select('-refreshToken');

    if (!user) {
      throw ApiError.notFound('User not found.');
    }

    return user;
  }

  /**
   * Toggle user active/suspend status
   */
  static async toggleUserStatus(id: string, isActive: boolean, currentAdminId: string): Promise<IUser> {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw ApiError.badRequest('Invalid user ID format.');
    }

    if (id === currentAdminId && !isActive) {
      throw ApiError.badRequest('You cannot deactivate your own Super Admin account.');
    }

    const user = await User.findByIdAndUpdate(
      id,
      { $set: { isActive } },
      { new: true }
    ).select('-refreshToken');

    if (!user) {
      throw ApiError.notFound('User not found.');
    }

    return user;
  }

  /**
   * Reset user's password
   */
  static async resetUserPassword(id: string, newPassword: string): Promise<void> {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw ApiError.badRequest('Invalid user ID format.');
    }

    const user = await User.findById(id).select('+password');
    if (!user) {
      throw ApiError.notFound('User not found.');
    }

    user.password = newPassword;
    await user.save();
  }

  /**
   * Delete user
   */
  static async deleteUser(id: string, currentAdminId: string): Promise<void> {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw ApiError.badRequest('Invalid user ID format.');
    }

    if (id === currentAdminId) {
      throw ApiError.badRequest('You cannot delete your own Super Admin account.');
    }

    const user = await User.findByIdAndDelete(id);
    if (!user) {
      throw ApiError.notFound('User not found.');
    }
  }

  /**
   * View all customers across the platform
   */
  static async getCustomers(params: {
    page?: number;
    limit?: number;
    search?: string;
    status?: string;
    agentId?: string;
  }) {
    const page = Math.max(1, params.page || 1);
    const limit = Math.max(1, Math.min(100, params.limit || 10));
    const skip = (page - 1) * limit;

    const query: Record<string, unknown> = {};

    if (params.search) {
      const searchRegex = new RegExp(params.search.trim(), 'i');
      query.$or = [{ name: searchRegex }, { email: searchRegex }, { phone: searchRegex }];
    }

    if (params.status) {
      query.status = params.status;
    }

    if (params.agentId && mongoose.Types.ObjectId.isValid(params.agentId)) {
      query.createdBy = params.agentId;
    }

    const [customers, total] = await Promise.all([
      Customer.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('createdBy', 'name email role'),
      Customer.countDocuments(query),
    ]);

    return {
      customers,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Get detailed system and database info
   */
  static async getSystemInfo() {
    const memory = process.memoryUsage();
    const db = mongoose.connection.db;

    let collectionsList: { name: string; count: number }[] = [];
    if (db) {
      try {
        const collections = await db.listCollections().toArray();
        collectionsList = await Promise.all(
          collections.map(async (col) => {
            const count = await db.collection(col.name).countDocuments();
            return { name: col.name, count };
          })
        );
      } catch {
        // Fallback if permission/driver issue
      }
    }

    return {
      server: {
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        uptimeSeconds: Math.floor(process.uptime()),
        pid: process.pid,
      },
      memory: {
        heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
        heapTotalMb: Math.round(memory.heapTotal / 1024 / 1024),
        rssMb: Math.round(memory.rss / 1024 / 1024),
        externalMb: Math.round(memory.external / 1024 / 1024),
      },
      database: {
        readyState: mongoose.connection.readyState,
        status: mongoose.connection.readyState === 1 ? 'Connected' : 'Disconnected',
        name: mongoose.connection.name,
        host: mongoose.connection.host,
        port: mongoose.connection.port,
        collections: collectionsList,
      },
    };
  }
}

