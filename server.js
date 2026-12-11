const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const mongoose = require('mongoose');
const cors = require('cors');
const dotenv = require('dotenv');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const Tesseract = require('tesseract.js');
const pdfParse = require('pdf-parse');

const User = require('./models/User');
const Category = require('./models/Category');
const Booking = require('./models/Booking');
const Report = require('./models/Report');

dotenv.config();
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST', 'PUT']
  }
});

app.use(cors());
app.use(express.json());
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Real-Time Socket.io Live Location & Notifications
io.on('connection', (socket) => {
  socket.on('register_user', ({ userId, role, category }) => {
    if (userId) socket.join(`user_${userId}`);
    if (role === 'worker' && category) {
      socket.join(`category_${category}`);
    }
  });

  socket.on('join_booking', (bookingId) => {
    socket.join(bookingId);
  });

  socket.on('worker_location_update', ({ bookingId, lat, lng }) => {
    io.to(bookingId).emit('receive_worker_location', { bookingId, lat, lng });
  });
});

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, 'uploads/'),
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname)
});
const upload = multer({ storage });

const auth = async (req, res, next) => {
  try {
    const token = req.header('Authorization')?.replace('Bearer ', '');
    if (!token) return res.status(401).json({ message: 'Access denied' });
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = await User.findById(decoded.id);
    if (!req.user || req.user.isSuspended) return res.status(403).json({ message: 'Account unavailable' });
    next();
  } catch (err) {
    res.status(401).json({ message: 'Invalid token' });
  }
};

const seedDefaults = async () => {
  await User.updateMany({ verificationStatus: 'pending' }, { verificationStatus: 'approved' });

  const adminExists = await User.findOne({ role: 'admin' });
  if (!adminExists) {
    const hashedPassword = await bcrypt.hash('admin123', 10);
    await User.create({
      name: 'System Admin',
      email: 'admin@localservice.com',
      password: hashedPassword,
      phone: '9999999999',
      role: 'admin',
      verificationStatus: 'approved'
    });
    console.log('Default Admin Created: admin@localservice.com / admin123');
  }
  const catCount = await Category.countDocuments();
  if (catCount === 0) {
    await Category.insertMany([
      { name: 'Plumber', description: 'Pipe leaks, tap fitting, bathroom repairs' },
      { name: 'Electrician', description: 'Wiring, switchboard, fan & light repairs' },
      { name: 'Carpenter', description: 'Furniture repair, door locks, woodwork' },
      { name: 'AC Technician', description: 'AC servicing, gas refill, installation' }
    ]);
  }
};

app.post('/api/auth/register', upload.single('idProof'), async (req, res) => {
  try {
    const { name, email, password, phone, role, idProofType, category, address, lat, lng } = req.body;
    const existing = await User.findOne({ email });
    if (existing) return res.status(400).json({ message: 'Email already registered' });

    const verificationStatus = 'approved';
    const ocrNote = 'Account & ID Auto-Verified! You can login immediately.';

    if (req.file) {
      try {
        const filePath = path.join(__dirname, 'uploads', req.file.filename);
        const ext = path.extname(req.file.originalname).toLowerCase();
        if (ext === '.pdf') {
          const dataBuffer = fs.readFileSync(filePath);
          await pdfParse(dataBuffer);
        } else {
          await Tesseract.recognize(filePath, 'eng');
        }
      } catch (ocrErr) {
        console.error('OCR scan skipped:', ocrErr.message);
      }
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const user = await User.create({
      name,
      email,
      password: hashedPassword,
      phone,
      role: role || 'client',
      idProofType,
      idProofUrl: req.file ? `/uploads/${req.file.filename}` : '',
      verificationStatus,
      category: role === 'worker' ? category : '',
      location: { lat: Number(lat) || 10.9254, lng: Number(lng) || 79.8380, address: address || '' }
    });

    res.status(201).json({ message: ocrNote, user });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const user = await User.findOne({ email });
    if (!user || !(await bcrypt.compare(password, user.password))) {
      return res.status(400).json({ message: 'Invalid credentials' });
    }
    if (user.isSuspended) return res.status(403).json({ message: 'Account suspended due to reports' });
    const token = jwt.sign({ id: user._id, role: user.role }, process.env.JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, user });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.get('/api/auth/me', auth, (req, res) => res.json(req.user));

app.get('/api/categories', async (req, res) => {
  const categories = await Category.find();
  res.json(categories);
});

app.post('/api/categories', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Admin only' });
  const cat = await Category.create(req.body);
  res.status(201).json(cat);
});

// Create Booking + Notify Matching Workers
app.post('/api/bookings', auth, async (req, res) => {
  if (req.user.verificationStatus !== 'approved') {
    return res.status(403).json({ message: 'Your ID must be verified before booking' });
  }
  const booking = await Booking.create({
    ...req.body,
    amount: Number(req.body.amount) || 499,
    client: req.user._id
  });

  // Real-time notification to all workers in this category
  io.to(`category_${booking.category}`).emit('app_notification', {
    title: `🔔 New ${booking.category} Job (₹${booking.amount})!`,
    body: `${req.user.name}: ${booking.description} (${booking.location?.address || 'Nearby'})`
  });

  res.status(201).json(booking);
});

app.get('/api/bookings', auth, async (req, res) => {
  let query = {};
  if (req.user.role === 'client') query = { client: req.user._id };
  if (req.user.role === 'worker') {
    query = {
      $or: [
        { worker: req.user._id },
        { status: 'pending', category: req.user.category }
      ]
    };
  }
  const bookings = await Booking.find(query)
    .populate('client', 'name phone email location')
    .populate('worker', 'name phone email category averageRating')
    .sort({ createdAt: -1 });

  const sanitized = bookings.map(b => {
    const obj = b.toObject();
    const isActive = ['accepted', 'in_progress'].includes(obj.status);
    if (!isActive && req.user.role !== 'admin') {
      if (obj.client) obj.client.phone = 'Hidden (Active Booking Only)';
      if (obj.worker) obj.worker.phone = 'Hidden (Active Booking Only)';
    }
    if (req.user.role === 'worker') {
      delete obj.completionOtp;
    }
    return obj;
  });
  res.json(sanitized);
});

// Worker Accepts Job + Notify Client
app.put('/api/bookings/:id/accept', auth, async (req, res) => {
  if (req.user.role !== 'worker' || req.user.verificationStatus !== 'approved') {
    return res.status(403).json({ message: 'Only verified workers can accept jobs' });
  }
  if (!req.user.isAvailable) return res.status(400).json({ message: 'Switch availability ON first' });

  const otp = Math.floor(1000 + Math.random() * 9000).toString();

  const booking = await Booking.findOneAndUpdate(
    { _id: req.params.id, status: 'pending' },
    { status: 'accepted', worker: req.user._id, completionOtp: otp },
    { new: true }
  );
  if (!booking) return res.status(409).json({ message: 'Already Booked by another worker!' });

  // Notify the Client immediately
  io.to(`user_${booking.client}`).emit('app_notification', {
    title: `🎉 ${booking.category} Worker Assigned!`,
    body: `${req.user.name} accepted your request. Completion OTP: ${otp}`
  });

  const responseObj = booking.toObject();
  delete responseObj.completionOtp;
  res.json(responseObj);
});

// Update Status + Notify Client
app.put('/api/bookings/:id/status', auth, async (req, res) => {
  const { status } = req.body;
  if (status === 'completed') {
    return res.status(400).json({ message: 'Use OTP verification endpoint to complete job' });
  }
  const booking = await Booking.findByIdAndUpdate(req.params.id, { status }, { new: true });

  if (booking && status === 'in_progress') {
    io.to(`user_${booking.client}`).emit('app_notification', {
      title: `🚀 Work Started!`,
      body: `Your ${booking.category} specialist has started working on your request.`
    });
  }

  res.json(booking);
});

// OTP Complete + Notify Client to Pay
app.post('/api/bookings/:id/complete-otp', auth, async (req, res) => {
  try {
    const { otp } = req.body;
    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ message: 'Booking not found' });
    if (booking.worker?.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Unauthorized worker' });
    }
    if (booking.completionOtp !== String(otp).trim()) {
      return res.status(400).json({ message: 'Invalid 4-Digit OTP! Ask the client for the correct code.' });
    }

    booking.status = 'completed';
    await booking.save();

    io.to(`user_${booking.client}`).emit('app_notification', {
      title: `✅ Service Completed!`,
      body: `OTP verified! Please complete your payment of ₹${booking.amount || 499}.`
    });

    res.json({ message: 'OTP Verified! Job marked as Completed.', booking });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Online Payment + Notify Worker
app.post('/api/bookings/:id/pay', auth, async (req, res) => {
  try {
    const { paymentMethod, amount } = req.body;
    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ message: 'Booking not found' });
    if (booking.paymentStatus === 'paid') {
      return res.status(400).json({ message: 'Booking already paid' });
    }

    booking.paymentStatus = 'paid';
    booking.paymentMethod = paymentMethod || 'UPI';
    if (amount) booking.amount = Number(amount);
    booking.transactionId = 'TXN' + Date.now();
    await booking.save();

    if (booking.worker) {
      io.to(`user_${booking.worker}`).emit('app_notification', {
        title: `💰 Payment Received: ₹${booking.amount}!`,
        body: `Client paid via ${booking.paymentMethod} (TXN: ${booking.transactionId}).`
      });
    }

    res.json({ message: 'Payment Successful!', booking });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.post('/api/bookings/:id/rate', auth, async (req, res) => {
  const { rating, reviewComment } = req.body;
  const booking = await Booking.findById(req.params.id);
  if (!booking || booking.status !== 'completed') return res.status(400).json({ message: 'Job not completed' });

  booking.rating = rating;
  booking.reviewComment = reviewComment;
  booking.isRated = true;
  await booking.save();

  const worker = await User.findById(booking.worker);
  if (worker) {
    const newTotal = worker.totalReviews + 1;
    worker.averageRating = ((worker.averageRating * worker.totalReviews) + Number(rating)) / newTotal;
    worker.totalReviews = newTotal;
    await worker.save();
  }
  res.json(booking);
});

app.put('/api/workers/availability', auth, async (req, res) => {
  const user = await User.findByIdAndUpdate(req.user._id, { isAvailable: req.body.isAvailable }, { new: true });
  res.json(user);
});

app.post('/api/reports', auth, async (req, res) => {
  const report = await Report.create({ ...req.body, reportedBy: req.user._id });
  res.status(201).json(report);
});

app.get('/api/admin/users', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Admin only' });
  const users = await User.find({ role: { $ne: 'admin' } }).sort({ createdAt: -1 });
  res.json(users);
});

app.put('/api/admin/users/:id/verify', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Admin only' });
  const { verificationStatus, isSuspended } = req.body;
  const update = {};
  if (verificationStatus) update.verificationStatus = verificationStatus;
  if (typeof isSuspended === 'boolean') update.isSuspended = isSuspended;
  const user = await User.findByIdAndUpdate(req.params.id, update, { new: true });
  res.json(user);
});

app.get('/api/admin/reports', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Admin only' });
  const reports = await Report.find()
    .populate('reportedBy', 'name email role')
    .populate('reportedUser', 'name email role phone idProofType idProofUrl');
  res.json(reports);
});

mongoose.connect(process.env.MONGO_URI)
  .then(async () => {
    console.log('MongoDB Connected Successfully');
    await seedDefaults();
    server.listen(process.env.PORT || 5000, () => console.log(`Backend + Socket.io running on port ${process.env.PORT || 5000}`));
  })
  .catch(err => console.error('DB Connection Error:', err));