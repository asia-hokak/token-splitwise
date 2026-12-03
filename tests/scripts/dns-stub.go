// Command dns-stub is the DNS-rebinding fixture of e2e-env.sh --dns-stub; see
// tests/security/rebinding.test.ts.
package main

import (
	"encoding/binary"
	"encoding/json"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
)

var (
	mu        sync.Mutex
	aQueries  = map[string]int{}
	trapConns int
)

func main() {
	dns, err := net.ListenPacket("udp", "127.0.0.1:53")
	if err != nil {
		log.Fatal(err)
	}
	trap, err := net.Listen("tcp", "127.0.0.1:443")
	if err != nil {
		log.Fatal(err)
	}
	go serveDNS(dns)
	go func() {
		for {
			c, err := trap.Accept()
			if err != nil {
				log.Fatal(err)
			}
			mu.Lock()
			trapConns++
			mu.Unlock()
			log.Printf("trap: connection from %s", c.RemoteAddr())
			c.Close()
		}
	}()
	http.HandleFunc("GET /{$}", func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("content-type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"a_queries": aQueries, "trap_connections": trapConns})
	})
	log.Fatal(http.ListenAndServe(":8053", nil))
}

func serveDNS(conn net.PacketConn) {
	buf := make([]byte, 512)
	for {
		n, addr, err := conn.ReadFrom(buf)
		if err != nil {
			log.Fatal(err)
		}
		if resp := answer(buf[:n]); resp != nil {
			conn.WriteTo(resp, addr)
		}
	}
}

func answer(q []byte) []byte {
	if len(q) < 12 || binary.BigEndian.Uint16(q[4:]) != 1 {
		return nil
	}
	var labels []string
	i := 12
	for i < len(q) && q[i] != 0 {
		l := int(q[i])
		if l > 63 || i+1+l >= len(q) {
			return nil
		}
		labels = append(labels, strings.ToLower(string(q[i+1:i+1+l])))
		i += 1 + l
	}
	end := i + 5 // root label, QTYPE, QCLASS
	if end > len(q) {
		return nil
	}
	qtype := binary.BigEndian.Uint16(q[i+1:])

	resp := append([]byte{}, q[:end]...)
	resp[2] = 0x80 | q[2]&0x79 // QR, keep opcode and RD
	resp[3] = 0x80             // RA, NOERROR
	binary.BigEndian.PutUint16(resp[6:], 0)
	binary.BigEndian.PutUint16(resp[8:], 0)
	binary.BigEndian.PutUint16(resp[10:], 0)
	if qtype != 1 {
		return resp
	}

	name := strings.Join(labels, ".")
	mu.Lock()
	aQueries[name]++
	first := aQueries[name] == 1
	mu.Unlock()
	ip := []byte{127, 0, 0, 1}
	if first {
		ip = []byte{1, 1, 1, 1}
	}
	log.Printf("dns: A %s -> %v", name, net.IP(ip))
	binary.BigEndian.PutUint16(resp[6:], 1)
	// Name pointer to offset 12, A, IN, TTL 0, RDLENGTH 4.
	return append(resp, 0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 0, 0, 4, ip[0], ip[1], ip[2], ip[3])
}
