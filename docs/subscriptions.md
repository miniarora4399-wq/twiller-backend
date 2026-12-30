# Subscription testing

The posting allowance resets on the first day of each month in Asia/Kolkata.
Existing accounts initialize their count from tweets in the current month.
Users must verify their Firebase email before posting or purchasing.

The backend needs Firebase Admin credentials, Razorpay key ID and secret,
Brevo API key and sender email, and MongoDB 5.0 or newer. Ensure MongoDB can
create the unique indexes on Firebase UID and payment ID. Keep credentials
in the deployment secret store.

Use Razorpay test mode to verify checkout, activation, duplicate verification,
invoice delivery and the 10:00–11:00 IST boundaries before going live.
The backend closes new orders outside the window and checks payment creation
time. Checkout is also closed by the browser at the cutoff. A previously issued
Razorpay order can still be paid directly at the gateway. Such payments are
flagged for review and require a refund through Razorpay. Strict prevention
of gateway-side payments requires a gateway mechanism with expiration.

The backend checks recent orders and retries pending invoices every minute
while the service is running. Monitor orders marked `reviewRequired` and
payments older than the 48-hour reconciliation window.
