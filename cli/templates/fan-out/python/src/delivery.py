# {{name}}'s deliveries: the orders to bring to someone's home, which the subscription's FilterPolicy in template.yaml
# chooses, so that this function is never called for the others. Yours to change: tell the courier.
from orders import each


def handler(event, context):
    return each(event, delivery)


def delivery(order):
    address = order.get("address")
    if not isinstance(address, str) or not address:
        raise ValueError("No address to bring it to")
    return f"To bring to {order.get('customer')}, {address}"
