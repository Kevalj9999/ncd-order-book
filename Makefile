.PHONY: up down burst

up:
	docker compose up --build -d

down:
	docker compose down -v

burst:
	./burst.sh $(BASE_URL)
