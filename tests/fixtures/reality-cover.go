package main

import (
	"crypto/tls"
	"log"
	"net/http"
	"os"
)

func main() {
	if len(os.Args) != 5 {
		log.Fatal("usage: reality-cover ADDRESS CERT KEY GROUP")
	}
	var groups []tls.CurveID
	switch os.Args[4] {
	case "X25519":
		groups = []tls.CurveID{tls.X25519}
	case "X25519MLKEM768":
		groups = []tls.CurveID{tls.X25519MLKEM768}
	case "ANY":
	default:
		log.Fatal("unsupported fixture group")
	}
	server := &http.Server{
		Addr:      os.Args[1],
		TLSConfig: &tls.Config{MinVersion: tls.VersionTLS13, CurvePreferences: groups},
		Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte("ghostroute fixture response"))
		}),
	}
	log.Fatal(server.ListenAndServeTLS(os.Args[2], os.Args[3]))
}
