package auth

import (
	"strings"
	"testing"
)

func TestPasswordHashRoundTrip(t *testing.T) {
	h, err := hashPassword("correct horse battery staple")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(h, "$argon2id$v=19$m=65536,t=3,p=4$") {
		t.Fatalf("unexpected PHC header: %q", h)
	}
	if !verifyPassword(h, "correct horse battery staple") {
		t.Error("right password rejected")
	}
	if verifyPassword(h, "correct horse battery stapl") {
		t.Error("wrong password accepted")
	}
	h2, _ := hashPassword("correct horse battery staple")
	if h == h2 {
		t.Error("two hashes of one password are equal: salt is not random")
	}
}

func TestVerifyPasswordRejectsUnparseableHash(t *testing.T) {
	good, err := hashPassword("pw")
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.Split(good, "$")
	for name, h := range map[string]string{
		"empty":         "",
		"garbage":       "not a hash",
		"bcrypt":        "$2a$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234",
		"argon2i":       strings.Replace(good, "argon2id", "argon2i", 1),
		"wrong version": strings.Replace(good, "v=19", "v=16", 1),
		"huge memory":   strings.Replace(good, "m=65536", "m=4294967295", 1),
		"zero time":     strings.Replace(good, "t=3", "t=0", 1),
		"zero threads":  strings.Replace(good, "p=4", "p=0", 1),
		"param junk":    strings.Replace(good, "p=4", "p=4,x=1", 1),
		"bad salt b64":  strings.Join([]string{"", parts[1], parts[2], parts[3], "!!!", parts[5]}, "$"),
		"short key":     strings.Join([]string{"", parts[1], parts[2], parts[3], parts[4], "AAAA"}, "$"),
		"extra field":   good + "$x",
	} {
		t.Run(name, func(t *testing.T) {
			if verifyPassword(h, "pw") {
				t.Errorf("hash %q verified", h)
			}
		})
	}
}

func BenchmarkHashPassword(b *testing.B) {
	for b.Loop() {
		if _, err := hashPassword("a reasonably long password"); err != nil {
			b.Fatal(err)
		}
	}
}
