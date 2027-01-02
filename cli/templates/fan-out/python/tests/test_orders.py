# The two functions, outside their CodeUri so that no package holds them: python3 -m unittest, from the application's
# folder. Their batch is SQS's event, as Lambda gives it, each message's body an order as it was published.
import json
import pathlib
import unittest

import delivery
import orders
import receipt

EVENTS = pathlib.Path(__file__).parents[1] / "events"


def event(name):
    return json.loads((EVENTS / f"{name}.json").read_text(encoding="utf-8"))


class OrdersTest(unittest.TestCase):
    def test_a_receipt_is_made_for_every_order_one_without_an_address_too(self):
        self.assertEqual(receipt.handler(event("batch"), None), {"batchItemFailures": []})
        self.assertEqual(receipt.receipt(event("pickup-order")), "A receipt of 42.500 TND for Amira")

    def test_a_delivery_needs_an_address_an_order_without_one_is_named_failed_alone(self):
        batch = event("batch")

        answer = delivery.handler(batch, None)

        self.assertEqual(answer, {"batchItemFailures": [{"itemIdentifier": batch["Records"][1]["messageId"]}]})
        self.assertEqual(delivery.delivery(event("home-order")), "To bring to Sami, 12 rue de Marseille, Tunis")

    def test_a_receipt_needs_a_customer_and_a_total(self):
        with self.assertRaisesRegex(ValueError, "No customer"):
            receipt.receipt({"total": 3})
        with self.assertRaisesRegex(ValueError, "No total"):
            receipt.receipt({"customer": "Amira", "total": "3"})

    def test_a_message_that_is_no_order_fails_alone_and_the_orders_after_it_are_done(self):
        done = []
        bodies = ["not json", "null", '{"order": "A-20"}']
        records = [{"messageId": f"id-{index}", "body": body} for index, body in enumerate(bodies)]

        answer = orders.each({"Records": records}, lambda order: done.append(order["order"]))

        self.assertEqual(answer, {"batchItemFailures": [{"itemIdentifier": "id-0"}, {"itemIdentifier": "id-1"}]})
        self.assertEqual(done, ["A-20"])


if __name__ == "__main__":
    unittest.main()
