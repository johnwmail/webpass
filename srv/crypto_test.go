package srv

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSecretBoxRoundTrip(t *testing.T) {
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i)
	}
	box, err := newSecretBox(key)
	if err != nil {
		t.Fatalf("newSecretBox: %v", err)
	}

	plain := "JBSWY3DPEHPK3PXP"
	enc, err := box.EncryptString(plain)
	if err != nil {
		t.Fatalf("encrypt: %v", err)
	}
	if enc == plain {
		t.Fatal("ciphertext equals plaintext")
	}
	got, err := box.DecryptString(enc)
	if err != nil {
		t.Fatalf("decrypt: %v", err)
	}
	if got != plain {
		t.Fatalf("expected %q, got %q", plain, got)
	}

	// Legacy plaintext values pass through unchanged.
	if legacy, err := box.DecryptString("PLAINTEXT"); err != nil || legacy != "PLAINTEXT" {
		t.Fatalf("legacy passthrough failed: %q %v", legacy, err)
	}
}

func TestSecretBoxRejectsTamperedCiphertext(t *testing.T) {
	key := make([]byte, 32)
	box, err := newSecretBox(key)
	if err != nil {
		t.Fatalf("newSecretBox: %v", err)
	}
	enc, err := box.EncryptString("secret")
	if err != nil {
		t.Fatalf("encrypt: %v", err)
	}

	// Flip the last base64 character.
	last := enc[len(enc)-1]
	repl := byte('A')
	if last == 'A' {
		repl = 'B'
	}
	tampered := enc[:len(enc)-1] + string(repl)
	if _, err := box.DecryptString(tampered); err == nil {
		t.Fatal("expected tampered ciphertext to fail")
	}
}

func TestLoadSecretBoxRequiresExternalKey(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "test.sqlite3")
	jwtKey := []byte("0123456789abcdef0123456789abcdef")

	t.Setenv("DATA_ENCRYPTION_KEY", "")
	if _, err := loadSecretBox(dbPath, jwtKey); err == nil {
		t.Fatal("expected an error when DATA_ENCRYPTION_KEY is unset for a persistent DB")
	}
	if _, err := os.Stat(filepath.Join(dir, "data_encryption.key")); !os.IsNotExist(err) {
		t.Fatal("loadSecretBox must not create a key file next to the database")
	}

	// An explicitly supplied key works and is used consistently across loads.
	hexKey := "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
	t.Setenv("DATA_ENCRYPTION_KEY", hexKey)
	box1, err := loadSecretBox(dbPath, jwtKey)
	if err != nil {
		t.Fatalf("loadSecretBox: %v", err)
	}
	enc, err := box1.EncryptString("value")
	if err != nil {
		t.Fatalf("encrypt: %v", err)
	}
	box2, err := loadSecretBox(dbPath, jwtKey)
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	plain, err := box2.DecryptString(enc)
	if err != nil || plain != "value" {
		t.Fatalf("expected external key to decrypt, got %q %v", plain, err)
	}

	// In-memory databases may derive an ephemeral key from JWT_SECRET.
	t.Setenv("DATA_ENCRYPTION_KEY", "")
	if _, err := loadSecretBox(":memory:", jwtKey); err != nil {
		t.Fatalf("memory db without DATA_ENCRYPTION_KEY: %v", err)
	}
}

func TestParseEncryptionKey(t *testing.T) {
	hexKey := "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
	key, err := parseEncryptionKey(hexKey)
	if err != nil {
		t.Fatalf("hex key: %v", err)
	}
	if len(key) != 32 {
		t.Fatalf("expected 32-byte key, got %d", len(key))
	}
	if _, err := parseEncryptionKey("short"); err == nil {
		t.Fatal("expected short key to be rejected")
	}
	if _, err := parseEncryptionKey("change-me-to-a-random-32-byte-hex"); err == nil {
		t.Fatal("expected placeholder key to be rejected")
	}
}
