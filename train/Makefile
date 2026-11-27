CC ?= gcc
CFLAGS ?= -O3 -march=native -Wall -Wextra -Wno-misleading-indentation -Wno-missing-field-initializers

symgo: symgo.c
	$(CC) $(CFLAGS) -o $@ $< -lpthread -lm

clean:
	rm -f symgo
