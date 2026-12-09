# Email Service Integration Guide

This document describes the email notification system used by the AID website and *** how to integrate it with external applications with the same account !***(e.g., Figma plugin "Need Help" feature).

---

## Service Overview

| Component | Technology | Purpose |
|-----------|-----------|---------|
| **Email Delivery** | [Resend](https://resend.com) | Send formatted HTML emails (free tier: 3,000/month) |
| **Database** | Firebase Firestore | Store contact submissions persistently |
| **Backend** | Firebase Cloud Functions | Automatically trigger emails on new submissions |
| **Notifications** | CallMeBot (optional) | Real-time WhatsApp alerts |

---

## Architecture

```
┌─────────────────┐      ┌──────────────────────┐      ┌─────────────────┐
│  Contact Form   │      │   Firebase Firestore │      │  Cloud Function │
│  (Website)      │─────►│   `contacts` collection│────►│   `onNewLead`   │
└─────────────────┘      └──────────────────────┘      └────────┬────────┘
                                                                │
┌─────────────────┐                                             │
│  Figma Plugin   │─────────────────────────────────────────────┤
│  (Need Help)    │                                             │
└─────────────────┘                                             ▼
                                                       ┌─────────────────┐
                                                       │     Resend      │
                                                       │  Email Service  │
                                                       └────────┬────────┘
                                                                │
                                                                ▼
                                                       ┌─────────────────┐
                                                       │ ilan.dahn@gmail │
                                                       │     .com        │
                                                       └─────────────────┘
```

**How it works:**
1. User submits form data (website or plugin)
2. Data is written to Firestore `contacts` collection
3. Cloud function `onNewLead` triggers automatically
4. Resend sends formatted HTML email to the configured recipient
5. (Optional) WhatsApp notification sent via CallMeBot

---

## Current Configuration

| Setting | Value |
|---------|-------|
| Firebase Project | `theaid-ai-website` |
| Firestore Collection | `contacts` |
| Email Recipient | `ilan.dahn@gmail.com` |
| Email Sender | `AID Leads <onboarding@resend.dev>` |
| Cloud Function | `onNewLead` |

---

## Data Schema

When submitting to the email service, use this exact schema:

```typescript
interface ContactSubmission {
  name: string;        // Required - sender's name
  email: string;       // Required - sender's email address
  company?: string;    // Optional - company/organization name
  message: string;     // Required - the message content
  source?: string;     // Optional - identify where submission came from
  createdAt: Timestamp; // Auto-generated server timestamp
}
```

### Example Document
```json
{
  "name": "John Doe",
  "email": "john@example.com",
  "company": "Acme Inc",
  "message": "I need help with the Figma plugin integration",
  "source": "figma-plugin",
  "createdAt": "2025-01-17T10:30:00Z"
}
```

---

## Figma Plugin Integration

### Recommended Approach: Direct Firestore Write

The simplest integration reuses the existing infrastructure. When your plugin writes to the `contacts` collection, the email is sent automatically.

### Step 1: Install Firebase SDK

```bash
npm install firebase
```

### Step 2: Create Firebase Configuration

Create a `firebase.ts` file in your plugin:

```typescript
import { initializeApp } from 'firebase/app';
import { getFirestore } from 'firebase/firestore';

const firebaseConfig = {
  apiKey: "AIzaSyCI9mP5qqKe4Zf5ulBEAQCtwZWATk63TlM",
  authDomain: "theaid-ai-website.firebaseapp.com",
  projectId: "theaid-ai-website",
  storageBucket: "theaid-ai-website.firebasestorage.app",
  messagingSenderId: "1098765432",
  appId: "YOUR_APP_ID"
};

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app);
```

> **Note:** Get the full config from the Firebase Console: Project Settings > General > Your apps

### Step 3: Implement the Help Request Function

```typescript
import { collection, addDoc, serverTimestamp } from 'firebase/firestore';
import { db } from './firebase';

interface HelpRequest {
  name: string;
  email: string;
  message: string;
  company?: string;
}

export async function sendHelpRequest(data: HelpRequest): Promise<boolean> {
  try {
    await addDoc(collection(db, 'contacts'), {
      name: data.name,
      email: data.email,
      company: data.company || '',
      message: data.message,
      source: 'figma-plugin-help',  // Identifies submission source
      createdAt: serverTimestamp(),
    });

    return true;
  } catch (error) {
    console.error('Failed to send help request:', error);
    return false;
  }
}
```

### Step 4: Use in Your Plugin UI

```typescript
// Example usage in Figma plugin
const handleHelpSubmit = async () => {
  setLoading(true);

  const success = await sendHelpRequest({
    name: userName,
    email: userEmail,
    message: helpMessage,
  });

  if (success) {
    showNotification('Help request sent! We\'ll get back to you soon.');
    closeHelpModal();
  } else {
    showNotification('Failed to send. Please try again.', 'error');
  }

  setLoading(false);
};
```

---

## Email Template

The cloud function sends a formatted HTML email containing:

- Sender's name and email (with mailto link)
- Company name (if provided)
- Full message content
- Lead ID for tracking
- Timestamp of submission
- Link to admin dashboard

---

## Testing Your Integration

1. **Submit a test message** from your plugin
2. **Check Firestore** in the Firebase Console:
   - Navigate to Firestore Database
   - Look in the `contacts` collection
   - Verify your document appears with correct data
3. **Verify email delivery** - check the configured inbox
4. **Check Cloud Function logs** in Firebase Console > Functions > Logs

---

## Troubleshooting

| Issue | Solution |
|-------|----------|
| Document not appearing in Firestore | Verify Firebase config is correct, check browser console for errors |
| Email not received | Check Cloud Function logs for errors, verify Resend API key is set |
| Permission denied error | Ensure Firestore security rules allow writes to `contacts` |

### Firestore Security Rules

If you encounter permission errors, ensure rules allow writes:

```javascript
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /contacts/{contactId} {
      allow create: if true;  // Allow anyone to submit contact form
      allow read: if request.auth != null;  // Only authenticated users can read
    }
  }
}
```

---

## Environment Variables Reference

For the website implementation, these are the environment variables used:

```env
# Firebase Configuration
VITE_FIREBASE_API_KEY=AIzaSyCI9mP5qqKe4Zf5ulBEAQCtwZWATk63TlM
VITE_FIREBASE_AUTH_DOMAIN=theaid-ai-website.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=theaid-ai-website
VITE_FIREBASE_STORAGE_BUCKET=theaid-ai-website.firebasestorage.app
VITE_FIREBASE_MESSAGING_SENDER_ID=<your-sender-id>
VITE_FIREBASE_APP_ID=<your-app-id>

# Optional: WhatsApp Notifications
VITE_CALLMEBOT_PHONE=<phone-number>
VITE_CALLMEBOT_KEY=<api-key>
```

---

## Source Files Reference

| File | Description |
|------|-------------|
| `aid-website/functions/src/index.ts:21-88` | Cloud function that sends emails via Resend |
| `aid-website/src/components/organisms/ContactSection/ContactSection.tsx` | Website contact form implementation |
| `aid-website/src/lib/firebase.ts` | Firebase initialization |

---

## Alternative Integration Options

### Option B: HTTP Endpoint (Future)

If you prefer not to include Firebase SDK in your plugin, an HTTP endpoint could be created:

```typescript
// Future: POST https://us-central1-theaid-ai-website.cloudfunctions.net/submitContact
// Body: { name, email, company, message }
```

This would require creating an additional Cloud Function.

### Option C: Direct Resend API (Not Recommended)

Calling Resend API directly is possible but not recommended because:
- Exposes API key in client code
- Bypasses logging and tracking
- Doesn't store submissions in database
