// Importing required modules
import { Sequelize } from 'sequelize'; // Sequelize is used to handle SQL databases
import dotenv from 'dotenv'; // dotenv is used to load environment variables

// Load environment variables from the .env file
dotenv.config();

// Create a Sequelize instance with the DATABASE_URL from the .env file
// This connects to the PostgreSQL database
const sequelize = new Sequelize(process.env.DATABASE_URL, {
  dialect: 'postgres', // Specify PostgreSQL as the database dialect
  logging: false, // Disable query logging (optional for cleaner logs)
  // Bounded pool: fail a request after 30s instead of hanging forever when
  // the DB is saturated, and drop idle connections the host may kill.
  pool: { max: 10, min: 0, acquire: 30000, idle: 10000, evict: 10000 },
  // Retry queries that hit transient network blips (Neon/hosted Postgres
  // drops idle connections; the first query after that would 500).
  retry: {
    max: 3,
    match: [
      /ECONNRESET/, /ETIMEDOUT/, /EPIPE/, /ECONNREFUSED/,
      /SequelizeConnectionError/, /SequelizeConnectionRefusedError/,
      /SequelizeConnectionAcquireTimeoutError/, /Connection terminated unexpectedly/,
    ],
  },
  dialectOptions: {
    keepAlive: true,
    // DB_SSL=false only for a local Postgres without TLS (dev/tests).
    ssl: process.env.DB_SSL === 'false' ? false : {
      require: true, // SSL is required for secure database connections
      rejectUnauthorized: false, // This is needed for some hosted databases like Neon
    },
  },
});

// Function to test the connection with the database
const connectDB = async () => {
  try {
    // Attempt to authenticate with the database
    await sequelize.authenticate();
    console.log('Database connected successfully'); // Connection was successful
  } catch (error) {
    // Log the error if the connection fails
    console.error('Database connection error:', error);
    process.exit(1); // Exit the process to prevent the app from running with no database
  }
};

// Export the Sequelize instance and the connection function
export { sequelize, connectDB };
