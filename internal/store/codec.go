package store

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base32"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/klauspost/compress/zstd"
)

// Stored values start with a format byte, so that plain and encrypted
// values can be told apart and the format can change later.
const (
	formatPlain     byte = 1
	formatAESGCM    byte = 2
	formatZstd      byte = 1 << 4 // flag: payload is zstd-compressed
	formatEncodings      = formatZstd
)

var (
	zenc, _ = zstd.NewWriter(nil, zstd.WithEncoderLevel(zstd.SpeedDefault))
	zdec, _ = zstd.NewReader(nil, zstd.WithDecoderConcurrency(0))
)

// ErrNoEncryptionKey is returned when an encrypted value is read without
// an encryption key.
var ErrNoEncryptionKey = errors.New("value is encrypted and no encryption key is configured")

// sealer encodes values for storage: optional zstd compression, then
// optional AES-256-GCM encryption.
type sealer struct {
	aead cipher.AEAD // nil when encryption is off
}

func newSealer(key []byte) (*sealer, error) {
	if key == nil {
		return &sealer{}, nil
	}
	if len(key) != 32 {
		return nil, fmt.Errorf("encryption key must be 32 bytes, got %d", len(key))
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &sealer{aead: aead}, nil
}

func (s *sealer) seal(plain []byte, compress bool) ([]byte, error) {
	var enc byte
	payload := plain
	if compress {
		payload = zenc.EncodeAll(plain, nil)
		enc |= formatZstd
	}
	if s.aead == nil {
		return append([]byte{formatPlain | enc}, payload...), nil
	}
	nonce := make([]byte, s.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	out := append([]byte{formatAESGCM | enc}, nonce...)
	return s.aead.Seal(out, nonce, payload, []byte{formatAESGCM | enc}), nil
}

func (s *sealer) open(stored []byte) ([]byte, error) {
	if len(stored) == 0 {
		return nil, errors.New("empty stored value")
	}
	hdr := stored[0]
	payload := stored[1:]
	switch hdr &^ formatEncodings {
	case formatPlain:
	case formatAESGCM:
		if s.aead == nil {
			return nil, ErrNoEncryptionKey
		}
		n := s.aead.NonceSize()
		if len(payload) < n {
			return nil, errors.New("encrypted value too short")
		}
		var err error
		payload, err = s.aead.Open(nil, payload[:n], payload[n:], []byte{hdr})
		if err != nil {
			return nil, fmt.Errorf("decrypting stored value (wrong encryption key?): %w", err)
		}
	default:
		return nil, fmt.Errorf("unknown stored value format %#x", hdr)
	}
	if hdr&formatZstd != 0 {
		return zdec.DecodeAll(payload, nil)
	}
	return payload, nil
}

// ParseEncryptionKey decodes a 32-byte key given as 64 hex digits or as
// standard base64.
func ParseEncryptionKey(s string) ([]byte, error) {
	s = strings.TrimSpace(s)
	if b, err := hex.DecodeString(s); err == nil && len(b) == 32 {
		return b, nil
	}
	if b, err := base64.StdEncoding.DecodeString(s); err == nil && len(b) == 32 {
		return b, nil
	}
	return nil, errors.New("encryption key must be 32 bytes, written as 64 hex digits or base64")
}

// LoadEncryptionKey reads an encryption key from a file.
func LoadEncryptionKey(path string) ([]byte, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return ParseEncryptionKey(string(b))
}

var idEncoding = base32.NewEncoding("0123456789abcdefghjkmnpqrstvwxyz").WithPadding(base32.NoPadding)

// newID returns a random identifier that sorts by creation time: 48 bits
// of milliseconds followed by 80 random bits, in lower-case base32.
func newID(now time.Time) string {
	var b [16]byte
	binary.BigEndian.PutUint64(b[:8], uint64(now.UnixMilli())<<16)
	if _, err := rand.Read(b[6:]); err != nil {
		panic(err)
	}
	return idEncoding.EncodeToString(b[:])
}
