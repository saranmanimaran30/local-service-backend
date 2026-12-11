const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
  name: { type: String, required: true },
  email: { type: String, required: true, unique: true },
  password: { type: String, required: true },
  phone: { type: String, required: true },
  role: { type: String, enum: ['client', 'worker', 'admin'], default: 'client' },
  idProofType: { type: String, default: 'Aadhaar / Voter ID' },
  idProofUrl: { type: String, default: '' },
  verificationStatus: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  isSuspended: { type: Boolean, default: false },
  category: { type: String, default: '' },
  isAvailable: { type: Boolean, default: true },
  location: {
    lat: { type: Number, default: 10.9254 },
    lng: { type: Number, default: 79.8380 },
    address: { type: String, default: '' }
  },
  averageRating: { type: Number, default: 0 },
  totalReviews: { type: Number, default: 0 }
}, { timestamps: true });

module.exports = mongoose.model('User', userSchema);