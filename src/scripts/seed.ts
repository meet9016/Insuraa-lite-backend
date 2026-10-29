import mongoose from 'express';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { User } from '../modules/user/user.model.js';
import { Customer } from '../modules/customer/customer.model.js';
import { Policy } from '../modules/policy/policy.model.js';
import { UserRole } from '../constants/roles.js';

const seedDatabase = async () => {
  try {
    console.log('🌱 Starting database seed for Insuraa Lite...');
    await connectDatabase();

    // Clear existing data (optional / safe reset)
    console.log('Cleaning up existing records...');
    await Policy.deleteMany({});
    await Customer.deleteMany({});
    await User.deleteMany({});

    // 1. Create Admin User
    const admin = await User.create({
      name: 'Admin User',
      email: 'admin@insuraa.com',
      password: 'password123',
      role: UserRole.ADMIN,
      phone: '+91 9876543210',
    });
    console.log('👤 Admin user created: admin@insuraa.com / password123');

    // 2. Create Agent User
    const agent = await User.create({
      name: 'Rahul Sharma',
      email: 'agent@insuraa.com',
      password: 'password123',
      role: UserRole.AGENT,
      phone: '+91 9876543211',
    });
    console.log('👤 Agent user created: agent@insuraa.com / password123');

    // 3. Create Sample Customers
    const customer1 = await Customer.create({
      name: 'Aarav Patel',
      email: 'aarav.patel@example.com',
      phone: '+91 9823456789',
      dateOfBirth: new Date('1990-05-15'),
      gender: 'Male',
      address: {
        street: '102 Green Heights, SG Highway',
        city: 'Ahmedabad',
        state: 'Gujarat',
        zipCode: '380054',
      },
      status: 'Active',
      notes: 'High net worth client, interested in wealth protection plans.',
      createdBy: agent._id,
    });

    const customer2 = await Customer.create({
      name: 'Priya Mehta',
      email: 'priya.mehta@example.com',
      phone: '+91 9876501234',
      dateOfBirth: new Date('1994-08-22'),
      gender: 'Female',
      address: {
        street: 'B-404 Sunshine Residency',
        city: 'Mumbai',
        state: 'Maharashtra',
        zipCode: '400050',
      },
      status: 'Active',
      notes: 'Family health insurance required.',
      createdBy: agent._id,
    });

    const customer3 = await Customer.create({
      name: 'Vikram Singh',
      email: 'vikram.singh@example.com',
      phone: '+91 9123456780',
      dateOfBirth: new Date('1985-11-03'),
      gender: 'Male',
      address: {
        street: 'Plot 45, Sector 18',
        city: 'Gurugram',
        state: 'Haryana',
        zipCode: '122001',
      },
      status: 'Lead',
      notes: 'Car insurance renewal due next month.',
      createdBy: agent._id,
    });

    console.log('👥 Sample customers created.');

    // 4. Create Sample Policies
    const now = new Date();
    const oneYearLater = new Date();
    oneYearLater.setFullYear(now.getFullYear() + 1);

    const expiringSoonDate = new Date();
    expiringSoonDate.setDate(now.getDate() + 14);

    await Policy.create([
      {
        policyNumber: 'POL-HLT-2026-001',
        customerId: customer1._id,
        policyType: 'Health',
        insurerName: 'Star Health Insurance',
        planName: 'Family Health Optima',
        premiumAmount: 24500,
        coverageAmount: 1500000,
        paymentFrequency: 'Yearly',
        startDate: now,
        endDate: oneYearLater,
        status: 'Active',
        notes: 'Includes cashless hospitalization at network hospitals.',
        createdBy: agent._id,
      },
      {
        policyNumber: 'POL-MOT-2026-002',
        customerId: customer3._id,
        policyType: 'Motor',
        insurerName: 'HDFC ERGO',
        planName: 'Comprehensive Private Car Policy',
        premiumAmount: 18200,
        coverageAmount: 850000,
        paymentFrequency: 'Yearly',
        startDate: new Date('2025-11-15'),
        endDate: expiringSoonDate,
        status: 'Expiring Soon',
        notes: 'Zero depreciation cover included. Renewal notification sent.',
        createdBy: agent._id,
      },
      {
        policyNumber: 'POL-LIF-2026-003',
        customerId: customer2._id,
        policyType: 'Term Life',
        insurerName: 'Tata AIA Life Insurance',
        planName: 'Sampoorna Raksha Supreme',
        premiumAmount: 32000,
        coverageAmount: 10000000,
        paymentFrequency: 'Yearly',
        startDate: now,
        endDate: oneYearLater,
        status: 'Active',
        notes: 'Accidental death benefit rider opted.',
        createdBy: admin._id,
      },
    ]);

    console.log('📑 Sample policies created.');
    console.log('✅ Seed completed successfully!');
  } catch (error) {
    console.error('❌ Error during seeding:', error);
  } finally {
    await disconnectDatabase();
    process.exit(0);
  }
};

seedDatabase();

